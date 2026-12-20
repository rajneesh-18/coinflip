import { join } from 'node:path';
import { record, save, terminal, testFile } from './phase-common.js';
import type { HuntFlake, HuntPhaseContext } from './phase-common.js';
import { reproduceTest } from './reproduce.js';
import { createWorktree, resetWorktree, targetRelativePath } from './worktrees.js';

export async function reproducePhase(
  context: HuntPhaseContext, flake: HuntFlake, attempt: number,
): Promise<void> {
  const saved = terminal(context, flake, 'reproduce', attempt);
  if (saved) {
    if (saved.state === 'failed') {
      context.ledger.setOutcome(context.id, flake.name, 'needs_you');
    }
    return;
  }
  const started = Date.now();
  const phase = record(flake, 'reproduce', attempt);
  context.ledger.setPhase(context.id, phase);
  try {
    await context.beforePhase?.('reproduce', flake, attempt);
    const worktree = createWorktree({
      target: context.target, runId: context.id, testName: flake.name,
    });
    resetWorktree(worktree);
    const result = await reproduceTest({
      id: context.id, attempt, testName: flake.name,
      testFile: testFile(flake.name),
      target: join(worktree.path, targetRelativePath(context.target, worktree.repository)),
      batchSize: context.batchSize, ledger: context.ledger,
      executor: context.executor,
    });
    phase.state = result.succeeded ? 'completed' : 'failed';
    phase.beforeCount = flake.failed;
    phase.beforeTotal = flake.total;
    phase.afterCount = result.failures;
    phase.afterTotal = result.runs;
    phase.verdict = JSON.stringify(result);
    await save(context, phase, started);
    if (!result.succeeded) {
      context.ledger.setOutcome(context.id, flake.name, 'needs_you');
    }
  } catch (error) {
    phase.state = 'running';
    phase.verdict = error instanceof Error ? error.message : String(error);
    await save(context, phase, started);
    throw error;
  }
}
