import { join } from 'node:path';
import { record, save, terminal, testFile } from './phase-common.js';
import type { HuntFlake, HuntPhaseContext } from './phase-common.js';
import { proveFix } from './prove.js';
import { createWorktree, resetWorktree, targetRelativePath } from './worktrees.js';

export async function provePhase(
  context: HuntPhaseContext, flake: HuntFlake, attempt: number,
): Promise<void> {
  const saved = terminal(context, flake, 'prove', attempt);
  if (saved) {
    if (saved.state === 'completed') {
      const published = Boolean(context.ledger.getRun(context.id)?.publish);
      const inspection = context.ledger.phase(context.id, flake.name, 'inspect', attempt);
      const testOnly = inspection?.flags.includes('only test code changed') ?? false;
      context.ledger.setOutcome(context.id, flake.name, testOnly
        ? 'fixed_in_test_code' : published ? 'pending' : 'fixed_not_published');
    }
    return;
  }
  const inspection = context.ledger.phase(context.id, flake.name, 'inspect', attempt);
  if (!inspection || inspection.state !== 'completed' || !inspection.commitId) return;
  const started = Date.now();
  const phase = record(flake, 'prove', attempt);
  context.ledger.setPhase(context.id, phase);
  try {
    await context.beforePhase?.('prove', flake, attempt);
    const worktree = createWorktree({
      target: context.target, runId: context.id, testName: flake.name,
      commitId: inspection.commitId,
    });
    resetWorktree({ ...worktree, commitId: inspection.commitId });
    const originalFlakes = new Set(
      context.ledger.detectedFailures(context.id).map((item) => item.name),
    );
    const result = await proveFix({
      id: context.id, attempt, testName: flake.name,
      testFile: testFile(flake.name),
      target: join(worktree.path, targetRelativePath(context.target, worktree.repository)),
      proveRuns: context.proveRuns,
      batchSize: context.batchSize, ledger: context.ledger, executor: context.executor,
      originalFlakes,
    });
    phase.state = result.passed ? 'completed' : 'failed';
    phase.commitId = inspection.commitId;
    phase.beforeCount = flake.failed;
    phase.beforeTotal = flake.total;
    phase.afterCount = result.afterCount;
    phase.afterTotal = result.runs;
    phase.verdict = JSON.stringify({
      reason: result.reason,
      condition: result.condition,
      failingRuns: result.failingRuns,
      normalRuns: result.normalRuns,
    });
    await save(context, phase, started);
    const published = Boolean(context.ledger.getRun(context.id)?.publish);
    const testOnly = inspection.flags.includes('only test code changed');
    let outcome: 'pending' | 'fixed_in_test_code' | 'fixed_not_published' | 'needs_you' = 'pending';
    if (result.reason.includes('too rare to prove')) {
      outcome = 'needs_you';
    } else if (result.passed) {
      outcome = testOnly ? 'fixed_in_test_code' : (published ? 'pending' : 'fixed_not_published');
    } else {
      outcome = 'pending';
    }
    context.ledger.setOutcome(context.id, flake.name, outcome);
  } catch (error) {
    phase.state = 'running';
    phase.verdict = error instanceof Error ? error.message : String(error);
    await save(context, phase, started);
    throw error;
  }
}
