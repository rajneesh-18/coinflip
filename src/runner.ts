import { execFileSync } from 'node:child_process';
import { open, rename, mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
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
import { log } from './log.js';
import { findProgram } from './program-path.js';

export function batchWorkflow(count: number, batchTool: ToolDefinition) {
  return defineWorkflow({
    name: 'Coinflip batches',
    steps: Array.from({ length: count }, (_, index) =>
      toolStep(`batch-${index}`, batchTool, { arguments: { batch: index } })),
  });
}

export function getTargetRevision(target: string): { commitId: string; dirty: boolean } {
  try {
    const git = findProgram('git');
    if (!git) return { commitId: 'unknown', dirty: false };
    const commitId = execFileSync(git, ['-C', target, 'rev-parse', 'HEAD'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const status = execFileSync(git, ['-C', target, 'status', '--porcelain'], {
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

const MAX_BATCH_ATTEMPTS = 5;
const INITIAL_RETRY_DELAY_MS = 1_000;
type Delay = (milliseconds: number) => Promise<void>;

export async function executeBatch(options: {
  id: string;
  batch: number;
  target: string;
  batchSize: number;
  ledger: Ledger;
  executor: Executor;
  delay: Delay;
  writeLog?: typeof log;
}): Promise<void> {
  const { id, batch, target, batchSize, ledger, executor, delay } = options;
  const writeLog = options.writeLog ?? log;
  if (ledger.hasBatch(id, batch)) return;
  for (let attempt = 1; attempt <= MAX_BATCH_ATTEMPTS; attempt += 1) {
    await writeLog(id, `batch ${batch} attempt ${attempt} started`);
    const results: TestResult[][] = [];
    for (let iteration = 0; iteration < batchSize; iteration += 1) {
      try {
        results.push(await executor.execute(target, id, batch, iteration));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        await writeLog(id, `infrastructure batch=${batch} iteration=${iteration}: ${reason}`);
        results.push([{ name: '__infrastructure__', outcome: 'infrastructure', reason }]);
      }
    }
    if (results.every((items) => items.length > 0 &&
      items.every((item) => item.outcome === 'infrastructure'))) {
      await writeLog(id, `batch ${batch} attempt ${attempt} failed entirely due to infrastructure`);
      if (attempt === MAX_BATCH_ATTEMPTS) {
        throw new Error(`Batch ${batch} failed due to infrastructure after ${MAX_BATCH_ATTEMPTS} tries; run can be resumed`);
      }
      await delay(INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1));
      continue;
    }
    ledger.recordBatch(id, batch, results);
    await writeLog(id, `batch ${batch} finished`);
    if (process.env.COINFLIP_TEST_CRASH_AFTER_LEDGER === String(batch)) {
      process.kill(process.pid, 'SIGKILL');
    }
    return;
  }
}

function createBatchTool(options: {
  id: string;
  target: string;
  batchSize: number;
  ledger: Ledger;
  executor: Executor;
  delay: Delay;
}): ToolDefinition<{ batch: number }, { batch: number }> {
  return {
    name: 'coinflip_batch',
    description: 'Run one idempotent Coinflip batch.',
    inputSchema: {
      type: 'object',
      properties: { batch: { type: 'integer' } },
      required: ['batch'],
    },
    annotations: { idempotent: true },
    execute: async ({ batch }) => {
      await executeBatch({ ...options, batch });
      return { batch };
    },
  };
}

function createWorkflowRunner(
  id: string,
  batches: number,
  batchTool: ToolDefinition,
): { runner: AgentWorkflowRunner; workflow: ReturnType<typeof batchWorkflow>['workflow']; checkpointPath: string } {
  const tools = new ToolRegistry();
  tools.register(batchTool);
  const checkpointPath = resolve('.coinflip', `${id}.checkpoint`);
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools }),
    maxSupersteps: batches + 2,
    onCheckpoint: (checkpoint) => saveCheckpoint(checkpointPath, checkpoint),
  });
  return { runner, workflow: batchWorkflow(batches, batchTool).workflow, checkpointPath };
}

export async function runBatches(options: {
  id: string;
  target: string;
  batches: number;
  batchSize: number;
  ledger: Ledger;
  executor: Executor;
  resume?: boolean;
  delay?: Delay;
  runKind?: 'run' | 'hunt';
  maxFlakes?: number;
  proveRuns?: number;
}): Promise<void> {
  const { id, target, batches, batchSize, ledger, executor } = options;
  const revision = getTargetRevision(target);
  if (!options.resume) {
    ledger.createRun(id, target, revision.commitId, revision.dirty, batches, batchSize, {
      kind: options.runKind, maxFlakes: options.maxFlakes, proveRuns: options.proveRuns,
    });
  }
  const run = ledger.getRun(id);
  if (!run) throw new Error(`Unknown run: ${ id }`);
  if (options.resume) {
    if (run.commitId !== revision.commitId || run.dirty !== revision.dirty) {
      throw new Error('Target commit or dirty state changed since run; refusing to resume');
    }
    await log(id, 'resume');
    await executor.cleanup?.(id);
  }
  const delay = options.delay ?? ((milliseconds) => new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds)));
  const batchTool = createBatchTool({
    id, target: run.target, batchSize: run.batchSize, ledger, executor, delay,
  });
  const { runner, workflow, checkpointPath } = createWorkflowRunner(id, run.batches, batchTool);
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
