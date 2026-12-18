import { execFileSync } from 'node:child_process';
import { open, rename, mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
  defineWorkflow,
  toolStep,
} from '@future-agi/omega-core';
import type { AgentWorkflowCheckpoint, ToolDefinition } from '@future-agi/omega-core';
import { runCheckpointedWorkflow } from './workflow-runner.js';
import { Ledger } from './ledger.js';
import type { Executor } from './executor.js';
import type { TestResult } from './ledger.js';
import { log } from './log.js';
import { findProgram } from './program-path.js';
import { retryBatch, type Delay } from './retry.js';
import {
  profileForBatch, seedFor, timeoutMultiplier, type ConditionProfile,
} from './conditions.js';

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
  const run = ledger.getRun(id);
  const requested = run?.conditions ?? ['normal'];
  const savedCondition = ledger.setBatchCondition(id, batch,
    profileForBatch(requested, batch), seedFor(id, batch));
  if (ledger.hasBatch(id, batch)) return;
  const results = await retryBatch({
    delay,
    onRetry: async (attempt) => {
      await writeLog(
        id, `batch ${batch} attempt ${attempt} failed entirely due to infrastructure`,
      );
    },
    execute: async () => {
      const memory = process.memoryUsage();
      ledger.recordActivity(id);
      await writeLog(id, `batch ${batch} started condition=${savedCondition.profile} ` +
        `seed=${savedCondition.seed} memory_rss_bytes=${memory.rss} ` +
        `memory_heap_used_bytes=${memory.heapUsed}`);
      const items: TestResult[][] = [];
      for (let iteration = 0; iteration < batchSize; iteration += 1) {
        try {
          items.push(await executor.execute(target, id, batch, iteration, undefined,
            savedCondition.profile, savedCondition.seed));
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          await writeLog(id, `infrastructure batch=${batch} iteration=${iteration}: ${reason}`);
          items.push([{ name: '__infrastructure__', outcome: 'infrastructure', reason }]);
        }
      }
      return items;
    },
    allInfrastructure: (items) => items.every((batchItems) => batchItems.length > 0 &&
      batchItems.every((item) => item.outcome === 'infrastructure')),
  }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Batch ${batch} failed due to infrastructure after 5 tries; run can be resumed: ${message}`,
    );
  });
  ledger.recordBatch(id, batch, results);
  await writeLog(id, `batch ${batch} finished`);
  if (process.env.COINFLIP_TEST_CRASH_AFTER_LEDGER === String(batch)) {
    process.kill(process.pid, 'SIGKILL');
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
  image?: string;
  nodeArgs?: string[];
  testFiles?: string[];
  iterationTimeout?: number;
  cpus?: number;
  conditions?: ConditionProfile[];
  workerModels?: string[];
  publish?: string;
  sonarProject?: string;
}): Promise<void> {
  const { id, target, batches, batchSize, ledger, executor } = options;
  const revision = getTargetRevision(target);
  if (!options.resume) {
    ledger.createRun(id, target, revision.commitId, revision.dirty, batches, batchSize, {
      kind: options.runKind, maxFlakes: options.maxFlakes, proveRuns: options.proveRuns,
      image: options.image, nodeArgs: options.nodeArgs, testFiles: options.testFiles,
      iterationTimeout: options.iterationTimeout, cpus: options.cpus,
      conditions: options.conditions, workerModels: options.workerModels,
      publish: options.publish, sonarProject: options.sonarProject, startedAt: Date.now(),
    });
  }
  const run = ledger.getRun(id);
  if (!run) throw new Error(`Unknown run: ${ id }`);
  await log(id, `configuration iteration-timeout=${run.iterationTimeout}s cpus=${run.cpus} ` +
    `conditions=${run.conditions.join(',')}`);
  if (options.resume) {
    if (run.commitId !== revision.commitId || run.dirty !== revision.dirty) {
      throw new Error('Target commit or dirty state changed since run; refusing to resume');
    }
    ledger.recordResume(id);
    await log(id, `resume at=${new Date().toISOString()}`);
    await executor.cleanup?.(id);
  }
  const delay = options.delay ?? ((milliseconds) =>
    new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds)));
  const batchTool = createBatchTool({
    id, target: run.target, batchSize: run.batchSize, ledger, executor, delay,
  });
  await runCheckpointedWorkflow({
    id, checkpointPath: resolve('.coinflip', `${id}.checkpoint`), steps: run.batches,
    tools: [batchTool], workflow: batchWorkflow(run.batches, batchTool).workflow,
    resume: Boolean(options.resume),
  });
  await log(id, 'finish');
}
