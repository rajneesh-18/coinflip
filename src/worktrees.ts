import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { requireProgram } from './program-path.js';

function git(args: string[], cwd: string): string {
  return execFileSync(requireProgram('git'), ['-C', cwd, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export interface WorktreeRecord {
  path: string;
  repository: string;
  commitId: string;
  branch: string;
}

export function inspectTarget(target: string): {
  repository: string; commitId: string; dirty: boolean;
} {
  const absolute = resolve(target);
  let repository: string;
  try {
    repository = git(['rev-parse', '--show-toplevel'], absolute);
  } catch {
    throw new Error('hunt target must be inside a git repository');
  }
  const dirty = git(['status', '--porcelain'], repository).length > 0;
  if (dirty) throw new Error('hunt target repository must be clean');
  return { repository, commitId: git(['rev-parse', 'HEAD'], repository), dirty };
}

function slug(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return cleaned.slice(0, 36) || 'test';
}

export function createWorktree(options: {
  target: string; runId: string; testName: string; commitId?: string; preserveExisting?: boolean;
}): WorktreeRecord {
  const target = resolve(options.target);
  const info = inspectTarget(target);
  const commitId = options.commitId ?? info.commitId;
  const hash = createHash('sha256').update(options.testName).digest('hex').slice(0, 12);
  const branch = `coinflip/${options.runId}/${slug(options.testName)}-${hash}`;
  const path = resolve('.coinflip', 'worktrees', options.runId,
    `${slug(options.testName)}-${hash}`);
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) {
    const existingBranch = git(['branch', '--show-current'], path);
    if (existingBranch !== branch) {
      throw new Error('existing repair worktree has an unexpected branch');
    }
    const record = { path, repository: info.repository, commitId, branch };
    if (!options.preserveExisting) resetWorktree(record);
    return record;
  }
  try {
    git(['worktree', 'add', '-b', branch, path, commitId], info.repository);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`could not create repair worktree: ${message}`);
  }
  return { path, repository: info.repository, commitId, branch };
}

export function worktreeHead(record: WorktreeRecord): string {
  return git(['rev-parse', 'HEAD'], record.path);
}

export function resetWorktree(record: WorktreeRecord): void {
  git(['reset', '--hard', record.commitId], record.path);
  git(['clean', '-fd'], record.path);
}

export function commitWorktree(record: WorktreeRecord, message: string): string {
  git(['-c', 'user.name=Coinflip', '-c', 'user.email=coinflip@noreply.invalid',
    'add', '-A'], record.path);
  git(['-c', 'user.name=Coinflip', '-c', 'user.email=coinflip@noreply.invalid',
    'commit', '-m', message], record.path);
  return git(['rev-parse', 'HEAD'], record.path);
}

export function targetRelativePath(target: string, repository: string): string {
  return resolve(target).slice(resolve(repository).length).replace(/^[/\\]/, '');
}
