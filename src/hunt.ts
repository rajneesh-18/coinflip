import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { defineWorkflow, toolStep } from '@future-agi/omega-core';
import type { ToolDefinition } from '@future-agi/omega-core';
import type { Executor } from './executor.js';
import type { Ledger } from './ledger.js';
import { runCheckpointedWorkflow } from './workflow-runner.js';
import { runBatches } from './runner.js';
import { log } from './log.js';
import { writeReport } from './report.js';
import { stopRecordedWorker, workerRecordPath } from './worker-process.js';
import {
  diagnosePhase, fixPhase, inspectPhase, markExhausted, publishPhase, gatePhase,
  addGateFailureComment, reproducePhase,
  provePhase, type HuntFlake, type HuntPhaseContext,
} from './phases.js';
import { createWorktree, worktreeHead } from './worktrees.js';
import type { DiagnoseCall } from './detective.js';
import type { ModelReview } from './skeptic.js';
import type { ConditionProfile } from './conditions.js';
import { profileForBatch, seedFor } from './conditions.js';
import { retryBatch } from './retry.js';

export interface HuntOptions {
  id: string;
  target: string;
  batches: number;
  batchSize: number;
  maxFlakes: number;
  proveRuns: number;
  image?: string;
  nodeArgs?: string[];
  testFiles?: string[];
  iterationTimeout?: number;
  cpus?: number;
  conditions?: ConditionProfile[];
  workerModels?: string[];
  ledger: Ledger;
  executor: Executor;
  resume?: boolean;
  diagnoseCall?: DiagnoseCall;
  fixer?: HuntPhaseContext['fixer'];
  modelReview?: ModelReview;
  beforePhase?: HuntPhaseContext['beforePhase'];
  connectionDelay?: HuntPhaseContext['connectionDelay'];
  publish?: string;
  sonarProject?: string;
  publisher?: HuntPhaseContext['publisher'];
  sonar?: HuntPhaseContext['sonar'];
  minHours?: number;
  now?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
}

interface PhaseInput {
  [key: string]: number | string;
  slot: number;
  phase: string;
  attempt: number;
}

function isAcceptedRepair(outcome: string): boolean {
  return [
    'fixed', 'fixed_not_published', 'fixed_in_test_code',
    'ready_for_review',
  ].includes(outcome);
}

function isNoFurtherAttempt(outcome: string): boolean {
  return [
    'fixed', 'fixed_not_published', 'fixed_in_test_code',
    'ready_for_review', 'needs_you',
  ].includes(outcome);
}

function phaseTool(
  context: HuntPhaseContext,
  flakes: HuntFlake[],
): ToolDefinition<PhaseInput, { done: boolean }> {
  return {
    name: 'coinflip_hunt_phase',
    description: 'Run one idempotent checkpointed hunt phase.',
    inputSchema: {
      type: 'object', properties: {
        slot: { type: 'integer' }, phase: { type: 'string' }, attempt: { type: 'integer' },
      }, required: ['slot', 'phase', 'attempt'],
    },
    annotations: { idempotent: true },
    execute: async ({ slot, phase, attempt }) => {
      const flake = flakes[slot];
      if (!flake || ['fixed', 'fixed_not_published', 'ready_for_review', 'needs_you']
        .includes(context.ledger.outcome(context.id, flake.name))) {
        return { done: true };
      }
      if (phase === 'reproduce') await reproducePhase(context, flake, attempt);
      if (phase === 'diagnose') await diagnosePhase(context, flake, attempt);
      if (phase === 'fix') await fixPhase(context, flake, attempt);
      if (phase === 'inspect') await inspectPhase(context, flake, attempt);
      if (phase === 'prove') await provePhase(context, flake, attempt);
      if (phase === 'publish' && context.publishEnabled) {
        await publishPhase(context, flake, attempt);
      }
      if (phase === 'gate' && context.publishEnabled) {
        await gatePhase(context, flake, attempt, context.sonar);
      }
      return { done: true };
    },
  };
}

function huntWorkflow(maxFlakes: number, tool: ToolDefinition) {
  const steps = [];
  for (let slot = 0; slot < maxFlakes; slot += 1) {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (attempt === 1) {
        steps.push(toolStep(`hunt-${slot}-reproduce-${attempt}`, tool, {
          arguments: { slot, phase: 'reproduce', attempt },
        }));
      }
      steps.push(toolStep(`hunt-${slot}-diagnose-${attempt}`, tool, {
        arguments: { slot, phase: 'diagnose', attempt },
      }));
      for (const phase of ['fix', 'inspect', 'prove', 'publish', 'gate']) {
        steps.push(toolStep(`hunt-${slot}-${phase}-${attempt}`, tool, {
          arguments: { slot, phase, attempt },
        }));
      }
    }
  }
  return defineWorkflow({ name: 'Coinflip hunt', steps });
}

async function runHuntWork(options: HuntOptions): Promise<void> {
  if (options.resume) {
    options.ledger.clearExhaustedModels(options.id);
    const recordPath = workerRecordPath(options.id);
    const hasWorkerRecord = existsSync(recordPath);
    await stopRecordedWorker(recordPath);
    if (hasWorkerRecord) {
      const base = options.ledger.getRun(options.id)?.commitId;
      if (!base) throw new Error(`Run ${options.id} has no recorded commit`);
      for (const flake of options.ledger.savedFlakes(options.id)) {
        const inspections = [3, 2, 1].map((attempt) =>
          options.ledger.phase(options.id, flake.name, 'inspect', attempt));
        const inspection = inspections.find((phase) => phase !== undefined);
        const tree = createWorktree({
          target: options.target, runId: options.id, testName: flake.name,
          commitId: inspection?.commitId ?? base, preserveExisting: true,
        });
        const head = worktreeHead(tree);
        const resetCommit = inspection?.commitId ?? (head !== base ? head : base);
        createWorktree({
          target: options.target, runId: options.id, testName: flake.name,
          commitId: resetCommit,
        });
      }
    }
  }
  if (!options.resume) {
    await runBatches({
      id: options.id, target: options.target, batches: options.batches,
      batchSize: options.batchSize, ledger: options.ledger, executor: options.executor,
      runKind: 'hunt', maxFlakes: options.maxFlakes, proveRuns: options.proveRuns,
      image: options.image, nodeArgs: options.nodeArgs, testFiles: options.testFiles,
      iterationTimeout: options.iterationTimeout, cpus: options.cpus,
      conditions: options.conditions, workerModels: options.workerModels,
      publish: options.publish, sonarProject: options.sonarProject,
    });
  } else {
    await runBatches({
      id: options.id, target: options.target, batches: options.batches,
      batchSize: options.batchSize, ledger: options.ledger, executor: options.executor,
      resume: true,
    });
  }
  if (!options.ledger.hasSavedFlakes(options.id)) {
    const flaky = options.ledger.flaky(options.id);
    const known = new Set(flaky.map((item) => item.name));
    const conditional = options.ledger.conditionDependent(options.id)
      .filter((item) => !known.has(item.name));
    const detected = [...flaky, ...conditional].slice(0, options.maxFlakes);
    options.ledger.setFlakes(options.id, detected);
  }
  const flakes = options.ledger.savedFlakes(options.id);
  for (const flake of flakes) {
    if (options.ledger.outcome(options.id, flake.name) === 'pending') {
      options.ledger.setOutcome(options.id, flake.name, 'pending');
    }
  }
  const context: HuntPhaseContext = {
    id: options.id, target: options.target, batchSize: options.batchSize,
    proveRuns: options.proveRuns, ledger: options.ledger, executor: options.executor,
    ...(options.diagnoseCall ? { diagnoseCall: options.diagnoseCall } : {}),
    ...(options.fixer ? { fixer: options.fixer } : {}),
    ...(options.modelReview ? { modelReview: options.modelReview } : {}),
    ...(options.beforePhase ? { beforePhase: options.beforePhase } : {}),
    ...(options.connectionDelay ? { connectionDelay: options.connectionDelay } : {}),
    publishEnabled: Boolean(options.publish),
    ...(options.publisher ? { publisher: options.publisher } : {}),
    ...(options.sonar ? { sonar: options.sonar } : {}),
  };
  const tool = phaseTool(context, flakes);
  const workflow = huntWorkflow(options.maxFlakes, tool);
  const steps = options.maxFlakes * 19;
  try {
    await runCheckpointedWorkflow({
      id: options.id, checkpointPath: resolve('.coinflip', `${options.id}.hunt.checkpoint`),
      steps, tools: [tool], workflow: workflow.workflow, resume: Boolean(options.resume),
      restartOnResumeFailure: true,
    });
  } catch (error) {
    if (options.minHours) {
      const flakes = options.ledger.savedFlakes(options.id);
      const hasPendingUsageLimit = flakes.some((flake) => {
        const outcome = options.ledger.outcome(options.id, flake.name);
        if (outcome !== 'pending') return false;
        const phases = [3, 2, 1].map((attempt) => options.ledger.phase(options.id, flake.name, 'fix', attempt));
        return phases.some((phase) => phase?.state === 'interrupted' && phase?.verdict === 'usage_limit');
      });
      if (hasPendingUsageLimit) {
        await log(options.id, 'model limit reached; repairs wait, monitoring goes on');
      } else {
        throw error;
      }
    } else {
      throw error;
    }
  }
  for (const flake of flakes) {
    const outcome = options.ledger.outcome(options.id, flake.name);
    if ([
      'fixed', 'fixed_not_published', 'fixed_in_test_code', 'ready_for_review',
    ].includes(outcome)) continue;
    const final = options.ledger.phase(options.id, flake.name, 'gate', 3) ??
      options.ledger.phase(options.id, flake.name, 'prove', 3) ??
      options.ledger.phase(options.id, flake.name, 'inspect', 3) ??
      options.ledger.phase(options.id, flake.name, 'fix', 3);
    if (final && ['failed', 'rejected'].includes(final.state)) markExhausted(context, flake);
    if (options.publish && options.ledger.outcome(options.id, flake.name) === 'needs_you') {
      const gate = [3, 2, 1].map((attempt) => ({
        attempt, phase: options.ledger.phase(options.id, flake.name, 'gate', attempt),
      })).find((item) => item.phase?.state === 'failed');
      if (gate?.phase) {
        addGateFailureComment(context, flake, gate.attempt, gate.phase.verdict);
      }
    }
  }
  if (options.minHours) await monitorAfterRepair(options, context);
  await log(options.id, 'hunt finish');
}

async function monitorAfterRepair(
  options: HuntOptions, context: HuntPhaseContext,
): Promise<void> {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? ((milliseconds: number) =>
    new Promise((done) => setTimeout(done, milliseconds)));
  const delay = (milliseconds: number) => wait(milliseconds);
  const startedAt = options.ledger.reportStats(options.id).startedAt;
  const deadline = startedAt + options.minHours! * 60 * 60 * 1000;
  const run = options.ledger.getRun(options.id);
  const requested = run?.conditions ?? ['normal'];
  let batch = 0;
  while (options.ledger.hasMonitoringBatch(options.id, batch)) {
    batch += 1;
  }
  let nextRepairTime = now() + 30 * 60 * 1000;
  while (now() < deadline) {
    if (now() >= nextRepairTime) {
      options.ledger.clearExhaustedModels(options.id);
      const pendingFlakes = options.ledger.savedFlakes(options.id).filter(
        (flake) => options.ledger.outcome(options.id, flake.name) === 'pending'
      );
      for (const flake of pendingFlakes) {
        try {
          await repairMonitoringFlake(context, flake);
        } catch (error) {
          const phases = [3, 2, 1].map((attempt) => options.ledger.phase(options.id, flake.name, 'fix', attempt));
          const hasUsageLimit = phases.some((phase) => phase?.state === 'interrupted' && phase?.verdict === 'usage_limit');
          if (hasUsageLimit) {
            await log(options.id, 'model limit reached; repairs wait, monitoring goes on');
            break;
          } else {
            throw error;
          }
        }
      }
      nextRepairTime = now() + 30 * 60 * 1000;
    }
    const branches = [{ label: 'original', target: options.target }];
    for (const flake of options.ledger.savedFlakes(options.id)) {
      const outcome = options.ledger.outcome(options.id, flake.name);
      if (!isAcceptedRepair(outcome)) continue;
      const inspection = [3, 2, 1].map((attempt) =>
        options.ledger.phase(options.id, flake.name, 'inspect', attempt))
        .find((phase) => phase?.commitId);
      if (!inspection?.commitId) continue;
      const tree = createWorktree({ target: options.target, runId: options.id,
        testName: flake.name, commitId: inspection.commitId, preserveExisting: true });
      branches.push({ label: flake.name, target: tree.path });
    }

    const savedCondition = options.ledger.setBatchCondition(
      options.id, 1000000 + batch,
      profileForBatch(requested, batch), seedFor(options.id, batch),
    );

    let batchSuccess = false;
    let branchResults: { branch: string; rows: import('./ledger.js').TestResult[][] }[] = [];

    try {
      branchResults = await retryBatch({
        delay,
        onRetry: async (attempt) => {
          await log(options.id, `monitoring batch ${batch} attempt ${attempt} failed entirely due to infrastructure`);
        },
        execute: async () => {
          const results: { branch: string; rows: import('./ledger.js').TestResult[][] }[] = [];
          for (const branch of branches) {
            const memory = process.memoryUsage();
            await log(options.id, `monitoring batch=${batch} branch=${branch.label} ` +
              `condition=${savedCondition.profile} seed=${savedCondition.seed} ` +
              `memory_rss_bytes=${memory.rss} memory_heap_used_bytes=${memory.heapUsed}`);
            const rows: import('./ledger.js').TestResult[][] = [];
            for (let iteration = 0; iteration < options.batchSize; iteration += 1) {
              try {
                rows.push(await options.executor.execute(branch.target, options.id, batch,
                  iteration, undefined, savedCondition.profile, savedCondition.seed));
              } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                await log(options.id, `infrastructure monitoring batch=${batch} branch=${branch.label} iteration=${iteration}: ${reason}`);
                rows.push([{ name: '__infrastructure__', outcome: 'infrastructure', reason }]);
              }
            }
            results.push({ branch: branch.label, rows });
          }
          return results;
        },
        allInfrastructure: (results) => results.every((b) => b.rows.every((r) => r.length > 0 && r.every((item) => item.outcome === 'infrastructure'))),
      });
      batchSuccess = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await log(options.id, `monitoring batch ${batch} failed due to infrastructure after 5 tries; batch not counted: ${message}`);
    }

    if (batchSuccess) {
      options.ledger.recordMonitoringBatch(options.id, batch, branchResults);
      if (process.env.COINFLIP_TEST_CRASH_AFTER_MONITORING === String(batch)) {
        process.kill(process.pid, 'SIGKILL');
      }
      batch += 1;
    }

    const existing = options.ledger.savedFlakes(options.id);
    const knownNames = new Set(existing.map((flake) => flake.name));
    const capacity = options.maxFlakes - existing.length;
    const discovered = options.ledger.monitoringFlakes(options.id)
      .filter((flake) => !knownNames.has(flake.name)).slice(0, Math.max(0, capacity));
    if (discovered.length > 0) {
      options.ledger.setFlakes(options.id, [...existing, ...discovered]);
      for (const flake of discovered) {
        try {
          await repairMonitoringFlake(context, flake);
        } catch (error) {
          const phases = [3, 2, 1].map((attempt) => options.ledger.phase(options.id, flake.name, 'fix', attempt));
          const hasUsageLimit = phases.some((phase) => phase?.state === 'interrupted' && phase?.verdict === 'usage_limit');
          if (hasUsageLimit) {
            await log(options.id, 'model limit reached; repairs wait, monitoring goes on');
            break;
          } else {
            throw error;
          }
        }
      }
    }
    const remaining = deadline - now();
    if (remaining > 0) await wait(Math.min(60_000, remaining));
  }
}

async function repairMonitoringFlake(
  context: HuntPhaseContext, flake: HuntFlake,
): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (attempt === 1) {
      await reproducePhase(context, flake, attempt);
      if (context.ledger.outcome(context.id, flake.name) === 'needs_you') return;
    }
    await diagnosePhase(context, flake, attempt);
    await fixPhase(context, flake, attempt);
    await inspectPhase(context, flake, attempt);
    await provePhase(context, flake, attempt);
    if (context.publishEnabled) {
      await publishPhase(context, flake, attempt);
      await gatePhase(context, flake, attempt, context.sonar);
    }
    const outcome = context.ledger.outcome(context.id, flake.name);
    if (isNoFurtherAttempt(outcome)) return;
  }
  markExhausted(context, flake);
}

export async function runHunt(options: HuntOptions): Promise<void> {
  try {
    await runHuntWork(options);
  } finally {
    await writeReport(options.ledger, options.id);
  }
}
