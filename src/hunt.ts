import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { LocalSandbox } from '@future-agi/omega-core';
import type { Executor } from './executor.js';
import type { Ledger, PhaseRecord } from './ledger.js';
import { diagnose, type DiagnoseCall } from './detective.js';
import { runFixer, type FixResult } from './fixer.js';
import { log } from './log.js';
import { proveFix } from './prove.js';
import { geminiReview, getDiff, reviewDiff, type ModelReview } from './skeptic.js';
import {
  commitWorktree, createWorktree, inspectTarget, resetWorktree, targetRelativePath,
  type WorktreeRecord,
} from './worktrees.js';
import { runBatches } from './runner.js';

export interface HuntOptions {
  id: string;
  target: string;
  batches: number;
  batchSize: number;
  maxFlakes: number;
  proveRuns: number;
  image?: string;
  ledger: Ledger;
  executor: Executor;
  resume?: boolean;
  diagnoseCall?: DiagnoseCall;
  fixer?: (input: {
    worktree: string; briefPath: string; testName: string; attempt: number;
  }) => Promise<FixResult>;
  modelReview?: ModelReview;
}

async function savePhase(
  options: HuntOptions,
  record: PhaseRecord,
  started: number,
): Promise<void> {
  record.durationMs = Date.now() - started;
  options.ledger.setPhase(options.id, record);
  await log(options.id, `${record.testName} ${record.phase} ${record.state} ` +
    `attempt=${record.attempts} verdict=${record.verdict} model=${record.model} ` +
    `duration_ms=${record.durationMs}`);
}

function phase(testName: string, name: string, attempts: number): PhaseRecord {
  return {
    testName, phase: name, state: 'running', attempts, beforeCount: 0, afterCount: 0,
    verdict: '', flags: [], model: 'none', durationMs: 0,
  };
}

function slugTest(testName: string): string {
  return testName.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 64) || 'test';
}

function sourcePath(testName: string): string {
  return testName.split(' :: ')[0] ?? testName;
}

async function createDefaultFixer(input: {
  worktree: string; briefPath: string;
}): Promise<FixResult> {
  const sandbox = new LocalSandbox({
    // Tirion applies its own sandbox; an outer shell sandbox would block its settings and network.
    mode: 'local', root: input.worktree, confineShell: 'off', inheritEnv: false,
  });
  try {
    return await runFixer({
      runId: input.briefPath.split('/').at(-2) ?? 'hunt',
      worktree: input.worktree, briefPath: input.briefPath,
      timeoutSeconds: 900,
      changed: async () => (await getDiff(input.worktree)).length > 0,
      sandbox,
    });
  } finally {
    await sandbox.dispose();
  }
}

async function processFlake(options: HuntOptions, flake: {
  name: string; failed: number; total: number;
}, originalFlakes: Set<string>): Promise<void> {
  const prior = options.ledger.phases(options.id).filter((item) => item.testName === flake.name);
  if (prior.some((item) => item.phase === 'prove' && item.state === 'completed') ||
    prior.some((item) => item.state === 'needs_you' && item.verdict !== 'usage_limit')) return;
  const priorAttempt = Math.max(0, ...prior.filter((item) => item.phase === 'fix')
    .map((item) => item.attempts));
  const started = Date.now();
  const diagnosePhase = phase(flake.name, 'diagnose', 1);
  options.ledger.setPhase(options.id, diagnosePhase);
  await log(options.id, `${flake.name} diagnose running`);
  const testFile = sourcePath(flake.name);
  const source = await readFile(resolve(options.target, testFile), 'utf8').catch(() => '');
  const diagnosisInput = {
    testIdentity: flake.name, failureCount: flake.failed, totalRuns: flake.total,
    failureMessages: options.ledger.failures(options.id, flake.name), testSource: source,
  };
  const savedDiagnosis = prior.find((item) =>
    item.phase === 'diagnose' && item.state === 'completed');
  let diagnosis: Awaited<ReturnType<typeof diagnose>>;
  if (savedDiagnosis?.verdict.startsWith('{')) {
    diagnosis = JSON.parse(savedDiagnosis.verdict) as Awaited<ReturnType<typeof diagnose>>;
  } else if (options.diagnoseCall) {
    diagnosis = await diagnose(diagnosisInput, options.diagnoseCall);
  } else {
    diagnosis = await diagnose(diagnosisInput);
  }
  diagnosePhase.state = 'completed';
  diagnosePhase.beforeCount = flake.failed;
  diagnosePhase.model = diagnosis.model;
  diagnosePhase.verdict = JSON.stringify(diagnosis);
  await savePhase(options, diagnosePhase, started);

  let worktree: WorktreeRecord;
  try {
    const recordedCommit = options.ledger.getRun(options.id)?.commitId;
    worktree = createWorktree({
      target: options.target, runId: options.id, testName: flake.name,
      ...(recordedCommit ? { commitId: recordedCommit } : {}),
    });
  } catch (error) {
    const record = phase(flake.name, 'fix', 0);
    record.state = 'needs_you';
    record.verdict = error instanceof Error ? error.message : String(error);
    await savePhase(options, record, Date.now());
    return;
  }
  let rejection = '';
  for (let attempt = priorAttempt + 1; attempt <= 3; attempt += 1) {
    if (attempt > 1) resetWorktree(worktree);
    const fixPhase = phase(flake.name, 'fix', attempt);
    options.ledger.setPhase(options.id, fixPhase);
    await log(options.id, `${flake.name} fix running attempt=${attempt}`);
    const fixStarted = Date.now();
    const briefPath = resolve('.coinflip', 'work', options.id, `${attempt}-${slugTest(flake.name)}.md`);
    await mkdir(dirname(briefPath), { recursive: true });
    await writeFile(briefPath, [
      `Repair flaky test ${flake.name}.`,
      `Diagnosis: ${diagnosis.diagnosis.cause}`,
      `Evidence: ${diagnosis.diagnosis.evidence.join('; ')}`,
      `Suggested fix: ${diagnosis.diagnosis.suggestedFix}`,
      `Previous rejection: ${rejection || 'none'}`,
      'Preserve test coverage and make the smallest safe change.',
    ].join('\n'));
    const fixer = options.fixer ?? createDefaultFixer;
    let fixed = await fixer({ worktree: worktree.path, briefPath, testName: flake.name, attempt });
    if (fixed.status === 'connection_lost') {
      fixed = await fixer({ worktree: worktree.path, briefPath, testName: flake.name, attempt });
    }
    fixPhase.state = fixed.status === 'finished' ? 'completed' :
      fixed.status === 'usage_limit' ? 'needs_you' : 'failed';
    fixPhase.verdict = fixed.status;
    await savePhase(options, fixPhase, fixStarted);
    if (fixed.status === 'usage_limit') {
      fixPhase.state = 'needs_you';
      fixPhase.verdict = 'usage_limit; run can be resumed';
      await savePhase(options, fixPhase, fixStarted);
      throw new Error(`Usage limit reached; run ${options.id} can be resumed`);
    }
    if (!fixed.changed) {
      rejection = 'Fixer failed or produced an empty diff.';
      continue;
    }
    const inspectStarted = Date.now();
    const inspectPhase = phase(flake.name, 'inspect', attempt);
    options.ledger.setPhase(options.id, inspectPhase);
    await log(options.id, `${flake.name} inspect running attempt=${attempt}`);
    const targetPrefix = targetRelativePath(options.target, worktree.repository);
    const allowedDirectory = targetPrefix;
    const review = await reviewDiff(
      await getDiff(worktree.path), allowedDirectory,
      options.modelReview ?? (process.env.GEMINI_API_KEY ? geminiReview : undefined), source,
    );
    inspectPhase.state = review.verdict === 'accept' ? 'completed' : 'rejected';
    inspectPhase.verdict = review.reason;
    inspectPhase.flags = review.flags;
    inspectPhase.model = review.model;
    await savePhase(options, inspectPhase, inspectStarted);
    if (review.verdict === 'reject') {
      rejection = review.reason;
      continue;
    }
    const commitId = commitWorktree(worktree, `Repair flaky test ${flake.name}`);
    fixPhase.verdict = `finished:${commitId}`;
    options.ledger.setPhase(options.id, fixPhase);
    const proofStarted = Date.now();
    const proofPhase = phase(flake.name, 'prove', attempt);
    options.ledger.setPhase(options.id, proofPhase);
    await log(options.id, `${flake.name} prove running attempt=${attempt}`);
    const proof = await proveFix({
      id: options.id, attempt, testName: flake.name,
      testFile: [targetRelativePath(options.target, worktree.repository), testFile]
        .filter(Boolean).join('/'),
      target: worktree.path,
      proveRuns: options.proveRuns, batchSize: options.batchSize, ledger: options.ledger,
      executor: options.executor, originalFlakes,
    });
    proofPhase.state = proof.passed ? 'completed' : 'failed';
    proofPhase.beforeCount = proof.beforeCount;
    proofPhase.afterCount = proof.afterCount;
    proofPhase.verdict = proof.reason;
    await savePhase(options, proofPhase, proofStarted);
    if (proof.passed) {
      return;
    }
    rejection = proof.reason;
    resetWorktree(worktree);
  }
  const needsYou = phase(flake.name, 'fix', 3);
  needsYou.state = 'needs_you';
  needsYou.verdict = rejection || 'three attempts exhausted';
  await savePhase(options, needsYou, Date.now());
}

export async function runHunt(options: HuntOptions): Promise<void> {
  inspectTarget(options.target);
  if (!options.resume) {
    await runBatches({
      id: options.id, target: options.target, batches: options.batches,
      batchSize: options.batchSize, ledger: options.ledger, executor: options.executor,
      runKind: 'hunt', maxFlakes: options.maxFlakes, proveRuns: options.proveRuns,
    });
  } else {
    await runBatches({
      id: options.id, target: options.target, batches: options.batches,
      batchSize: options.batchSize, ledger: options.ledger, executor: options.executor,
      resume: true,
    });
  }
  const flaky = options.ledger.flaky(options.id).slice(0, options.maxFlakes);
  const originalFlakes = new Set(options.ledger.flaky(options.id).map((item) => item.name));
  for (const item of flaky) await processFlake(options, item, originalFlakes);
}
