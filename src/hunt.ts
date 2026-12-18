import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { defineWorkflow, toolStep } from '@future-agi/omega-core';
import type { ToolDefinition } from '@future-agi/omega-core';
import type { Executor } from './executor.js';
import type { Ledger } from './ledger.js';
import { runCheckpointedWorkflow } from './workflow-runner.js';
import { runBatches } from './runner.js';
import { log } from './log.js';
import { stopRecordedWorker, workerRecordPath } from './worker-process.js';
import {
  diagnosePhase, fixPhase, inspectPhase, markExhausted, publishPhase, gatePhase,
  addGateFailureComment,
  provePhase, type HuntFlake, type HuntPhaseContext,
} from './phases.js';
import { createWorktree, worktreeHead } from './worktrees.js';
import type { DiagnoseCall } from './detective.js';
import type { ModelReview } from './skeptic.js';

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
}

interface PhaseInput {
  [key: string]: number | string;
  slot: number;
  phase: string;
  attempt: number;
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

export async function runHunt(options: HuntOptions): Promise<void> {
  if (options.resume) {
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
    const detected = options.ledger.flaky(options.id).slice(0, options.maxFlakes);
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
  const steps = options.maxFlakes * 18;
  await runCheckpointedWorkflow({
    id: options.id, checkpointPath: resolve('.coinflip', `${options.id}.hunt.checkpoint`),
    steps, tools: [tool], workflow: workflow.workflow, resume: Boolean(options.resume),
    restartOnResumeFailure: true,
  });
  for (const flake of flakes) {
    const outcome = options.ledger.outcome(options.id, flake.name);
    if (['fixed', 'fixed_not_published', 'ready_for_review'].includes(outcome)) continue;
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
  await log(options.id, 'hunt finish');
}
