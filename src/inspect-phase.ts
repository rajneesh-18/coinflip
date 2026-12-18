import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { geminiReview, getDiff, reviewDiff } from './skeptic.js';
import { record, save, terminal, phaseWorktree, testFile, log } from './phase-common.js';
import type { HuntFlake, HuntPhaseContext } from './phase-common.js';
import { commitWorktree, targetRelativePath, worktreeHead } from './worktrees.js';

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
    const tree = phaseWorktree(context, flake);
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
    const diagnosis = context.ledger.phase(context.id, flake.name, 'diagnose', attempt)?.verdict ?? '';
    const review = await reviewDiff(diff, targetPath,
      context.modelReview ?? (process.env.GEMINI_API_KEY ? geminiReview : undefined),
      source, diagnosis, (model, reason) => log(context.id,
        `model skipped model=${model} reason=${reason.replace(/\s+/g, ' ').slice(0, 160)}`));
    phase.state = review.verdict === 'accept' ? 'completed' : 'rejected';
    phase.verdict = review.verdict === 'reject'
      ? `${review.reason}\nPrevious diff:\n${diff.slice(0, 1200)}` : review.reason;
    phase.flags = review.model === 'none'
      ? [...review.flags, 'model review skipped'] : review.flags;
    phase.model = review.model;
    if (review.verdict === 'accept') {
      phase.commitId = commitWorktree(tree, `Repair flaky test ${flake.name}`);
    }
    await save(context, phase, started);
  } catch (error) {
    phase.state = 'running';
    phase.verdict = error instanceof Error ? error.message : String(error);
    await save(context, phase, started);
    throw error;
  }
}
