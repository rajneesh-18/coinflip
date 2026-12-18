import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { LocalSandbox } from '@future-agi/omega-core';
import type { Executor } from './executor.js';
import type { Ledger, PhaseRecord } from './ledger.js';
import { diagnose, type DiagnoseCall } from './detective.js';
import { runFixer, type FixResult } from './fixer.js';
import { log } from './log.js';
import { proveFix } from './prove.js';
import { stopRecordedWorker, workerRecordPath } from './worker-process.js';
import { geminiReview, getDiff, reviewDiff, type ModelReview } from './skeptic.js';
import {
  commitWorktree, createWorktree, resetWorktree, targetRelativePath, worktreeHead,
} from './worktrees.js';

export interface HuntFlake { name: string; failed: number; total: number }

export interface HuntPhaseContext {
  id: string;
  target: string;
  batchSize: number;
  proveRuns: number;
  ledger: Ledger;
  executor: Executor;
  diagnoseCall?: DiagnoseCall;
  fixer?: (input: {
    worktree: string; briefPath: string; testName: string; attempt: number;
  }) => Promise<FixResult>;
  modelReview?: ModelReview;
  beforePhase?: (name: string, flake: HuntFlake, attempt: number) => Promise<void>;
}

function record(flake: HuntFlake, name: string, attempt: number): PhaseRecord {
  return {
    testName: flake.name, phase: name, state: 'running', attempts: attempt,
    beforeCount: 0, afterCount: 0, verdict: '', flags: [], model: 'none', durationMs: 0,
  };
}

function terminal(context: HuntPhaseContext, flake: HuntFlake, name: string, attempt: number) {
  const saved = context.ledger.phase(context.id, flake.name, name, attempt);
  return saved && ['completed', 'rejected', 'failed'].includes(saved.state) ? saved : undefined;
}

async function save(
  context: HuntPhaseContext, phase: PhaseRecord, started: number,
): Promise<void> {
  phase.durationMs = Date.now() - started;
  context.ledger.setPhase(context.id, phase);
  await log(context.id, `${phase.testName} ${phase.phase} ${phase.state} ` +
    `attempt=${phase.attempts} verdict=${phase.verdict} model=${phase.model} ` +
    `duration_ms=${phase.durationMs}`);
}

function worktree(context: HuntPhaseContext, flake: HuntFlake, commitId?: string) {
  const runCommit = commitId ?? context.ledger.getRun(context.id)?.commitId;
  if (!runCommit) throw new Error(`Run ${context.id} has no recorded commit`);
  return createWorktree({
    target: context.target, runId: context.id, testName: flake.name,
    commitId: runCommit, preserveExisting: true,
  });
}

function testFile(name: string): string {
  return name.split(' :: ')[0] ?? name;
}

function slug(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 64) || 'test';
}

async function defaultFixer(input: { worktree: string; briefPath: string }): Promise<FixResult> {
  const sandbox = new LocalSandbox({
    mode: 'local', root: input.worktree, confineShell: 'off', inheritEnv: false,
  });
  try {
    return await runFixer({
      runId: input.briefPath.split('/').at(-2) ?? 'hunt', worktree: input.worktree,
      briefPath: input.briefPath, timeoutSeconds: 900,
      changed: async () => (await getDiff(input.worktree)).length > 0, sandbox,
    });
  } finally {
    await sandbox.dispose();
  }
}

export async function diagnosePhase(
  context: HuntPhaseContext, flake: HuntFlake, attempt: number,
): Promise<void> {
  if (terminal(context, flake, 'diagnose', attempt)) return;
  const started = Date.now();
  const phase = record(flake, 'diagnose', attempt);
  context.ledger.setPhase(context.id, phase);
  try {
    await context.beforePhase?.('diagnose', flake, attempt);
    const sourcePath = resolve(context.target, testFile(flake.name));
    const source = await readFile(sourcePath, 'utf8').catch(() => '');
    const input = {
      testIdentity: flake.name, failureCount: flake.failed, totalRuns: flake.total,
      failureMessages: context.ledger.failures(context.id, flake.name), testSource: source,
    };
    const diagnosis = await diagnose(input, context.diagnoseCall);
    phase.state = 'completed';
    phase.beforeCount = flake.failed;
    phase.model = diagnosis.model;
    phase.verdict = JSON.stringify(diagnosis);
    await save(context, phase, started);
  } catch (error) {
    phase.state = 'running';
    phase.verdict = error instanceof Error ? error.message : String(error);
    await save(context, phase, started);
    throw error;
  }
}

export async function fixPhase(
  context: HuntPhaseContext, flake: HuntFlake, attempt: number,
): Promise<void> {
  await stopRecordedWorker(workerRecordPath(context.id));
  if (terminal(context, flake, 'fix', attempt)) return;
  const diagnosisPhase = context.ledger.phase(context.id, flake.name, 'diagnose', 1);
  if (!diagnosisPhase || diagnosisPhase.state !== 'completed') return;
  const previous = attempt > 1
    ? context.ledger.phase(context.id, flake.name, 'prove', attempt - 1) ??
      context.ledger.phase(context.id, flake.name, 'inspect', attempt - 1) ??
      context.ledger.phase(context.id, flake.name, 'fix', attempt - 1)
    : undefined;
  if (attempt > 1 && (!previous || !['rejected', 'failed'].includes(previous.state))) return;
  const started = Date.now();
  const phase = record(flake, 'fix', attempt);
  context.ledger.setPhase(context.id, phase);
  try {
    await context.beforePhase?.('fix', flake, attempt);
    const base = context.ledger.getRun(context.id)?.commitId;
    if (!base) throw new Error(`Run ${context.id} has no recorded commit`);
    const tree = createWorktree({ target: context.target, runId: context.id,
      testName: flake.name, commitId: base });
    resetWorktree(tree);
    const diagnosis = JSON.parse(diagnosisPhase.verdict) as {
      diagnosis: { cause: string; evidence: string[]; suggestedFix: string };
    };
    const previousReason = attempt > 1 ? previous?.verdict ?? '' : '';
    const nameHash = createHash('sha256').update(flake.name).digest('hex').slice(0, 10);
    const briefPath = resolve('.coinflip', 'work', context.id,
      `${attempt}-${slug(flake.name)}-${nameHash}.md`);
    await mkdir(dirname(briefPath), { recursive: true });
    const brief = [
      `Repair flaky test ${flake.name}.`, `Diagnosis: ${diagnosis.diagnosis.cause}`,
      `Evidence: ${diagnosis.diagnosis.evidence.join('; ')}`,
      `Suggested fix: ${diagnosis.diagnosis.suggestedFix}`,
      `Previous rejection: ${previousReason || 'none'}`,
      'Fix the cause with the smallest safe change. Keep every test and assertion. ' +
      'Do not skip tests, add retries, or change other files. Only edit files and run ' +
      '`node --test` on the affected file, one run per command. Do not create or delete ' +
      'files, use git, or run anything else.',
    ].join('\n');
    await writeFile(briefPath, brief);
    const fixer = context.fixer ?? defaultFixer;
    let result = await fixer({ worktree: tree.path, briefPath, testName: flake.name, attempt });
    if (result.status === 'connection_lost') {
      result = await fixer({ worktree: tree.path, briefPath, testName: flake.name, attempt });
    }
    if (result.status === 'usage_limit') {
      phase.state = 'interrupted';
      phase.verdict = 'usage_limit';
      await save(context, phase, started);
      throw new Error(`Usage limit reached; run ${context.id} can be resumed`);
    }
    phase.state = result.changed && ['finished', 'failed'].includes(result.status)
      ? 'completed' : 'failed';
    if (result.output.includes('worker stopped early')) phase.flags = ['worker stopped early'];
    phase.verdict = result.changed ? 'finished' : result.output || result.status;
    await save(context, phase, started);
  } catch (error) {
    if (phase.state === 'running') {
      phase.verdict = error instanceof Error ? error.message : String(error);
      await save(context, phase, started);
    }
    throw error;
  }
}

export async function inspectPhase(
  context: HuntPhaseContext, flake: HuntFlake, attempt: number,
): Promise<void> {
  if (terminal(context, flake, 'inspect', attempt)) return;
  const fix = context.ledger.phase(context.id, flake.name, 'fix', attempt);
  if (!fix || fix.state !== 'completed') return;
  const started = Date.now();
  const phase = record(flake, 'inspect', attempt);
  context.ledger.setPhase(context.id, phase);
  try {
    await context.beforePhase?.('inspect', flake, attempt);
    const base = context.ledger.getRun(context.id)?.commitId;
    if (!base) throw new Error(`Run ${context.id} has no recorded commit`);
    const tree = worktree(context, flake);
    const targetPath = targetRelativePath(context.target, tree.repository);
    const sourcePath = resolve(context.target, testFile(flake.name));
    const source = await readFile(sourcePath, 'utf8').catch(() => '');
    const diff = await getDiff(tree.path);
    const head = worktreeHead(tree);
    if (!diff && head !== base) {
      phase.state = 'completed';
      phase.verdict = 'recovered committed fix';
      phase.commitId = head;
      await save(context, phase, started);
      return;
    }
    const review = await reviewDiff(diff, targetPath,
      context.modelReview ?? (process.env.GEMINI_API_KEY ? geminiReview : undefined), source);
    phase.state = review.verdict === 'accept' ? 'completed' : 'rejected';
    phase.verdict = review.reason;
    phase.flags = review.flags;
    phase.model = review.model;
    if (review.verdict === 'accept') {
      const commitId = commitWorktree(tree, `Repair flaky test ${flake.name}`);
      phase.commitId = commitId;
    }
    await save(context, phase, started);
  } catch (error) {
    phase.state = 'running';
    phase.verdict = error instanceof Error ? error.message : String(error);
    await save(context, phase, started);
    throw error;
  }
}

export async function provePhase(
  context: HuntPhaseContext, flake: HuntFlake, attempt: number,
): Promise<void> {
  if (terminal(context, flake, 'prove', attempt)) return;
  const inspection = context.ledger.phase(context.id, flake.name, 'inspect', attempt);
  if (!inspection || inspection.state !== 'completed' || !inspection.commitId) return;
  const started = Date.now();
  const phase = record(flake, 'prove', attempt);
  context.ledger.setPhase(context.id, phase);
  try {
    await context.beforePhase?.('prove', flake, attempt);
    const tree = worktree(context, flake, inspection.commitId);
    resetWorktree({ ...tree, commitId: inspection.commitId });
    const originalFlakes = new Set(
      context.ledger.savedFlakes(context.id).map((item) => item.name),
    );
    const result = await proveFix({
      id: context.id, attempt, testName: flake.name,
      testFile: [targetRelativePath(context.target, tree.repository), testFile(flake.name)]
        .filter(Boolean).join('/'), target: tree.path, proveRuns: context.proveRuns,
      batchSize: context.batchSize, ledger: context.ledger, executor: context.executor,
      originalFlakes,
    });
    phase.state = result.passed ? 'completed' : 'failed';
    phase.beforeCount = result.beforeCount;
    phase.afterCount = result.afterCount;
    phase.verdict = result.reason;
    await save(context, phase, started);
    context.ledger.setOutcome(context.id, flake.name, result.passed ? 'fixed' : 'pending');
  } catch (error) {
    phase.state = 'running';
    phase.verdict = error instanceof Error ? error.message : String(error);
    await save(context, phase, started);
    throw error;
  }
}

export function markExhausted(context: HuntPhaseContext, flake: HuntFlake): void {
  context.ledger.setOutcome(context.id, flake.name, 'needs_you');
  const latest = context.ledger.phase(context.id, flake.name, 'prove', 3) ??
    context.ledger.phase(context.id, flake.name, 'inspect', 3) ??
    context.ledger.phase(context.id, flake.name, 'fix', 3);
  if (latest && latest.state !== 'completed') {
    context.ledger.setPhase(context.id, {
      ...latest, verdict: latest.verdict || 'three attempts exhausted',
    });
  }
}


