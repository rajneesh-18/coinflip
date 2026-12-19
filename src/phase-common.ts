import { execFileSync } from 'node:child_process';
import { readFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { LocalSandbox } from '@future-agi/omega-core';
import type { Executor } from './executor.js';
import type { Ledger, PhaseRecord } from './ledger.js';
import { runFixer } from './fixer.js';
import type { FixResult } from './fixer.js';
import { log } from './log.js';
import { findProgram } from './program-path.js';
import { getDiff } from './skeptic.js';
import type { DiagnoseCall } from './detective.js';
import type { ModelReview } from './skeptic.js';
import { createWorktree } from './worktrees.js';

export interface HuntFlake { name: string; failed: number; total: number }

export interface PullRequestInfo { number: number; url: string }
export interface PublisherDriver {
  originMatches(target: string, repository: string): boolean;
  defaultBranch(target: string, repository: string): string;
  findPullRequest(target: string, repository: string, branch: string): PullRequestInfo | undefined;
  push(target: string, branch: string): void;
  createPullRequest(input: {
    target: string; repository: string; branch: string; base: string; title: string; body: string;
  }): PullRequestInfo;
  hasComment(target: string, repository: string, number: number, marker: string): boolean;
  comment(target: string, repository: string, number: number, body: string): void;
}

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
  connectionDelay?: (milliseconds: number) => Promise<void>;
  publishEnabled?: boolean;
  publisher?: PublisherDriver;
  sonar?: {
    fetcher?: typeof fetch; now?: () => number;
    wait?: (milliseconds: number) => Promise<void>;
  };
}

export function record(flake: HuntFlake, name: string, attempt: number): PhaseRecord {
  return {
    testName: flake.name, phase: name, state: 'running', attempts: attempt,
    beforeCount: 0, afterCount: 0, verdict: '', flags: [], model: 'none', durationMs: 0,
  };
}

export function terminal(
  context: HuntPhaseContext, flake: HuntFlake, name: string, attempt: number,
): PhaseRecord | undefined {
  const saved = context.ledger.phase(context.id, flake.name, name, attempt);
  return saved && ['completed', 'rejected', 'failed'].includes(saved.state) ? saved : undefined;
}

export async function save(
  context: HuntPhaseContext, phase: PhaseRecord, started: number,
): Promise<void> {
  phase.durationMs = Date.now() - started;
  let isJson = false;
  try {
    JSON.parse(phase.verdict);
    isJson = true;
  } catch {}
  if (!isJson) {
    phase.verdict = phase.verdict.slice(0, 2000);
  }
  context.ledger.setPhase(context.id, phase);
  await log(context.id, `${phase.testName} ${phase.phase} ${phase.state} ` +
    `attempt=${phase.attempts} verdict=${phase.verdict.replace(/[\r\n]+/g, ' ').slice(0, 120)} ` +
    `model=${phase.model} duration_ms=${phase.durationMs}`);
}

export function phaseWorktree(
  context: HuntPhaseContext, flake: HuntFlake, commitId?: string,
) {
  const runCommit = commitId ?? context.ledger.getRun(context.id)?.commitId;
  if (!runCommit) throw new Error(`Run ${context.id} has no recorded commit`);
  return createWorktree({
    target: context.target, runId: context.id, testName: flake.name,
    commitId: runCommit, preserveExisting: true,
  });
}

export function testFile(name: string): string {
  return name.split(' :: ')[0] ?? name;
}

export function slug(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 64) || 'test';
}

export async function defaultFixer(input: {
  worktree: string; briefPath: string; testName?: string; attempt?: number;
  providerProfile?: string; baseModel?: string;
}): Promise<FixResult> {
  const sandbox = new LocalSandbox({
    mode: 'local', root: input.worktree, confineShell: 'off', inheritEnv: false,
  });
  try {
    return await runFixer({
      runId: input.briefPath.split('/').at(-2) ?? 'hunt', worktree: input.worktree,
      briefPath: input.briefPath, timeoutSeconds: 900,
      changed: async () => (await getDiff(input.worktree)).length > 0, sandbox,
      providerProfile: input.providerProfile, baseModel: input.baseModel,
    });
  } finally {
    await sandbox.dispose();
  }
}

export function previousDiff(context: HuntPhaseContext, commitId?: string): string {
  const git = findProgram('git');
  if (!git || !commitId) return '';
  try {
    return execFileSync(git, ['-C', context.target, 'show', '--format=', '--no-ext-diff',
      commitId], { encoding: 'utf8', maxBuffer: 5_000_000 }).slice(0, 12_000);
  } catch {
    return '';
  }
}

export function escapePattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}


export { mkdir, dirname, readFile, resolve, log };
export type { Executor, Ledger };
