import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { findProgram } from './program-path.js';
import { geminiReview, getDiff, reviewDiff } from './skeptic.js';
import type { TestFileVersion } from './skeptic.js';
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
    const versions = await testVersions(diff, tree.path, base);
    const review = await reviewDiff(diff, targetPath,
      context.modelReview ?? (process.env.GEMINI_API_KEY ? geminiReview : undefined),
      source, diagnosis, (model, reason) => log(context.id,
        `model skipped model=${model} reason=${reason.replace(/\s+/g, ' ').slice(0, 160)}`),
      versions, attempt);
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

async function testVersions(
  diff: string, worktree: string, base: string,
): Promise<Record<string, TestFileVersion>> {
  const git = findProgram('git');
  if (!git) throw new Error('git executable not found in fixed system directories');
  const versions: Record<string, TestFileVersion> = {};
  const sections = diff.split(/^diff --git /m).slice(1);
  for (const section of sections) {
    const paths = [...(section.split('\n', 1)[0] ?? '').matchAll(/(?:^| )([ab]\/[^ ]+)/g)];
    const oldPath = paths[0]?.[1]?.slice(2) ?? '';
    const newPath = paths[1]?.[1]?.slice(2) ?? oldPath;
    const isTestPath = (path: string) =>
      /(?:\.test|\.spec|[-_]test)\.[cm]?[jt]sx?$|(?:^|\/)test\.[cm]?[jt]sx?$|(?:^|\/)tests?\//
        .test(path);
    if (!isTestPath(oldPath) && !isTestPath(newPath)) continue;
    const oldSource = oldPath && !section.includes('\n--- /dev/null')
      ? execFileSync(git, ['-C', worktree, 'show', `${base}:${oldPath}`], {
        encoding: 'utf8', maxBuffer: 5_000_000,
      }) : '';
    const newSource = section.includes('\n+++ /dev/null') ? '' :
      await readFile(resolve(worktree, newPath), 'utf8').catch(() => '');
    versions[newPath || oldPath] = { oldSource, newSource };
  }
  return versions;
}
