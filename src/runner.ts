import { execFileSync } from 'node:child_process';
import { open, rename, mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  AgentWorkflowRunner,
  defineWorkflow,
  OmegaRuntime,
  ToolRegistry,
  toolStep,
} from '@future-agi/omega-core';
import type { AgentWorkflowCheckpoint, ToolDefinition } from '@future-agi/omega-core';
import { Ledger } from './ledger.js';
import type { Executor } from './executor.js';
import type { TestResult } from './ledger.js';

export function batchWorkflow(count: number, batchTool: ToolDefinition) {
  return defineWorkflow({
    name: 'Coinflip batches',
    steps: Array.from({ length: count }, (_, index) =>
      toolStep(`batch-${index}`, batchTool, { arguments: { batch: index } })),
  });
}

export function getTargetRevision(target: string): { commitId: string; dirty: boolean } {
  try {
    const commitId = execFileSync('git', ['-C', target, 'rev-parse', 'HEAD'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const status = execFileSync('git', ['-C', target, 'status', '--porcelain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return { commitId, dirty: status.trim().length > 0 };
  } catch {
    return { commitId: 'unknown', dirty: false };
  }
}

export async function saveCheckpoint(
  path: string,
  checkpoint: AgentWorkflowCheckpoint,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  const file = await open(temporary, 'w');
  try {
    await file.writeFile(JSON.stringify(checkpoint));
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, path);
}

export async function loadCheckpoint(path: string): Promise<AgentWorkflowCheckpoint | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as AgentWorkflowCheckpoint;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function runBatches(options: {
  id: string;
  target: string;
  batches: number;
  batchSize: number;
  ledger: Ledger;
  executor: Executor;
  resume?: boolean;
}): Promise<void> {
  const { id, target, batches, batchSize, ledger, executor } = options;
  const revision = getTargetRevision(target);
  if (!options.resume) {
    ledger.createRun(id, target, revision.commitId, revision.dirty, batches, batchSize);
  }
  const run = ledger.getRun(id);
  if (!run) throw new Error(`Unknown run: ${id}`);
  if (options.resume) {
    await log(id, 'resume');
    await executor.cleanup?.(id);
  }

  const batchTool: ToolDefinition<{ batch: number }, { batch: number }> = {
    name: 'coinflip_batch',
    description: 'Run one idempotent Coinflip batch.',
    inputSchema: {
      type: 'object',
      properties: { batch: { type: 'integer' } },
      required: ['batch'],
    },
    annotations: { idempotent: true },
    execute: async ({ batch }) => {
      if (ledger.hasBatch(id, batch)) return { batch };
      await log(id, `batch ${batch} started`);
      const results: TestResult[][] = [];
      for (let iteration = 0; iteration < run.batchSize; iteration += 1) {
        try {
          results.push(await executor.execute(run.target, id, batch, iteration));
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          await log(id, `infrastructure batch=${batch} iteration=${iteration}: ${reason}`);
          results.push([{ name: '__infrastructure__', outcome: 'infrastructure', reason }]);
        }
      }
      ledger.recordBatch(id, batch, results);
      await log(id, `batch ${batch} finished`);
      if (process.env.COINFLIP_TEST_CRASH_AFTER_LEDGER === String(batch)) {
        process.kill(process.pid, 'SIGKILL');
      }
      return { batch };
    },
  };
  const workflow = batchWorkflow(run.batches, batchTool).workflow;
  const tools = new ToolRegistry();
  tools.register(batchTool);
  const checkpointPath = resolve('.coinflip', `${id}.checkpoint`);
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools }),
    maxSupersteps: run.batches + 2,
    onCheckpoint: (checkpoint) => saveCheckpoint(checkpointPath, checkpoint),
  });
  const checkpoint = options.resume ? await loadCheckpoint(checkpointPath) : undefined;
  const result = checkpoint
    ? await runner.resume(workflow, { input: {} }, { checkpoint })
    : await runner.run(workflow, { input: {} });
  if (result.status !== 'succeeded') {
    const failures = result.steps
      .map((step) => `${step.nodeId}:${step.status}:${step.error ?? ''}`)
      .join('; ');
    throw new Error(`Workflow ended with status ${result.status}: ${failures}`);
  }
  await log(id, 'finish');
}

export async function log(id: string, message: string): Promise<void> {
  const { appendFile } = await import('node:fs/promises');
  await mkdir('runs', { recursive: true });
  await appendFile(join('runs', `${id}.log`), `${new Date().toISOString()} ${message}\n`);
}
