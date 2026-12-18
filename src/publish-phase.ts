import { execFileSync } from 'node:child_process';
import { findProgram, requireProgram } from './program-path.js';
import { phaseWorktree, record, save, terminal } from './phase-common.js';
import type { HuntFlake, HuntPhaseContext, PublisherDriver } from './phase-common.js';
import type { PullRequestInfo } from './phase-common.js';

export type PullRequest = PullRequestInfo;

function run(program: string, args: string[], cwd: string): string {
  return execFileSync(program, args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function originMatches(target: string, repository: string): boolean {
  const git = findProgram('git');
  if (!git) throw new Error('git executable not found in fixed system directories');
  const origin = run(git, ['remote', 'get-url', 'origin'], target);
  const normalized = origin.toLowerCase().endsWith('.git')
    ? origin.slice(0, -4) : origin;
  return normalized === `https://github.com/${repository}` ||
    normalized === `git@github.com:${repository}` ||
    normalized === `ssh://git@github.com/${repository}`;
}

const MARKDOWN_SPECIAL = new Set('\\\\`*_{}[]()#+.!|>~-');

function escapeBody(value: string): string {
  let escaped = '';
  for (const character of value.slice(0, 1000)) {
    if (character === '\\r' || character === '\\n' || character === '\\t') {
      escaped += ' ';
    } else if (character === '@') {
      escaped += '@​';
    } else if (character === '<') {
      escaped += '&lt;';
    } else if (character === '>') {
      escaped += '&gt;';
    } else {
      if (MARKDOWN_SPECIAL.has(character)) escaped += '\\\\';
      escaped += character;
    }
  }
  return escaped;
}

function ghDriver(): PublisherDriver {
  return {
    originMatches,
    defaultBranch(target, repository) {
      const gh = requireProgram('gh');
      return run(gh, ['repo', 'view', repository, '--json', 'defaultBranchRef',
        '--jq', '.defaultBranchRef.name'], target);
    },
    findPullRequest(target, repository, branch) {
      const gh = requireProgram('gh');
      const output = run(gh, ['pr', 'list', '--repo', repository, '--head', branch,
        '--json', 'number,url', '--limit', '1'], target);
      const rows = JSON.parse(output) as PullRequest[];
      const first = rows[0];
      return first && Number.isSafeInteger(first.number) && typeof first.url === 'string'
        ? first : undefined;
    },
    push(target, branch) {
      const git = requireProgram('git');
      run(git, ['-C', target, 'push', '-u', 'origin', branch], target);
    },
    createPullRequest(input) {
      const gh = requireProgram('gh');
      const output = run(gh, ['pr', 'create', '--repo', input.repository, '--base', input.base,
        '--head', input.branch, '--title', input.title, '--body', input.body], input.target);
      const number = Number(output.match(/[0-9]+$/)?.[0]);
      return { number, url: output };
    },
    hasComment(target, repository, number, marker) {
      const gh = requireProgram('gh');
      const output = run(gh, ['pr', 'view', String(number), '--repo', repository,
        '--json', 'comments', '--jq', '[.comments[].body] | join("\\n")'], target);
      return output.includes(marker);
    },
    comment(target, repository, number, body) {
      const gh = requireProgram('gh');
      run(gh, ['pr', 'comment', String(number), '--repo', repository, '--body', body], target);
    },
  };
}

export function createPublisherDriver(): PublisherDriver {
  return ghDriver();
}

function bodyFor(context: HuntPhaseContext, flake: HuntFlake, attempt: number): string {
  const ledger = context.ledger;
  const runInfo = ledger.getRun(context.id);
  const diagnosis = ledger.phase(context.id, flake.name, 'diagnose', attempt);
  const proof = ledger.phase(context.id, flake.name, 'prove', attempt);
  let cause = 'not recorded';
  try {
    cause = (JSON.parse(diagnosis?.verdict ?? '{}') as { diagnosis?: { cause?: string } })
      .diagnosis?.cause ?? cause;
  } catch { /* Keep the bounded fallback for malformed ledger content. */ }
  const phaseRecords = ledger.phases(context.id).filter((phase) => phase.testName === flake.name);
  const modelNames = phaseRecords.map((phase) => phase.model).filter((model) => model !== 'none');
  const flags = phaseRecords.flatMap((phase) => phase.flags);
  return [
    `Test: ${escapeBody(flake.name)}`,
    `Cause (Detective's hypothesis): ${escapeBody(cause)}`,
    `Before: ${proof?.beforeCount ?? flake.failed}; after: ${proof?.afterCount ?? 0}`,
    `Flags: ${escapeBody(flags.join(', ') || 'none')}`,
    `Attempts: ${attempt}`,
    `Models: ${escapeBody([...new Set(modelNames)].join(', ') || 'none')}`,
    `Run configuration: ${escapeBody(runInfo?.publish ?? '')}`,
    '',
    'Needs a human review. Coinflip never merges.',
  ].join('\n');
}

export async function publishPhase(
  context: HuntPhaseContext, flake: HuntFlake, attempt: number,
): Promise<void> {
  if (terminal(context, flake, 'publish', attempt)) return;
  const proof = context.ledger.phase(context.id, flake.name, 'prove', attempt);
  if (!proof || proof.state !== 'completed' || !proof.commitId) return;
  const started = Date.now();
  const phase = record(flake, 'publish', attempt);
  context.ledger.setPhase(context.id, phase);
  try {
    await context.beforePhase?.('publish', flake, attempt);
    const config = context.ledger.getRun(context.id);
    const repository = config?.publish ?? '';
    const [owner, name, ...extra] = repository.split('/');
    const validOwner = (part: string | undefined) =>
      Boolean(part && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(part));
    const validRepository = (part: string | undefined) =>
      Boolean(part && /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9])?$/.test(part));
    if (!validOwner(owner) || !validRepository(name) || extra.length > 0) {
      throw new Error('invalid --publish repository');
    }
    const driver = context.publisher ?? ghDriver();
    if (!driver.originMatches(context.target, repository)) {
      throw new Error('origin does not match --publish repository');
    }
    const tree = phaseWorktree(context, flake, proof.commitId);
    const branch = tree.branch;
    const base = driver.defaultBranch(context.target, repository);
    if (branch === base) throw new Error('refusing to push the default branch');
    let pullRequest = driver.findPullRequest(context.target, repository, branch);
    driver.push(tree.path, branch);
    if (!pullRequest) {
      pullRequest = driver.createPullRequest({
        target: context.target, repository, branch, base,
        title: `Repair flaky test ${escapeBody(flake.name)}`,
        body: bodyFor(context, flake, attempt),
      });
    }
    phase.state = 'completed';
    phase.commitId = proof.commitId;
    phase.verdict = JSON.stringify(pullRequest);
    await save(context, phase, started);
  } catch (error) {
    phase.state = 'running';
    phase.verdict = error instanceof Error ? error.message : String(error);
    await save(context, phase, started);
    throw error;
  }
}

