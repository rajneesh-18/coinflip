import { record, save, terminal } from './phase-common.js';
import type { HuntFlake, HuntPhaseContext } from './phase-common.js';
import type { PullRequest } from './publish-phase.js';
import { createHash } from 'node:crypto';
import { createPublisherDriver } from './publish-phase.js';
import { escapeText } from './escape-text.js';

export interface GateIssue {
  rule: string;
  component: string;
  line?: number;
  message: string;
}

interface GateResult {
  status: 'OK' | 'ERROR' | 'UNKNOWN' | 'INTERRUPTED';
  conditions: unknown[];
  issues: GateIssue[];
}

interface GateOptions {
  fetcher?: typeof fetch;
  now?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
}

function pullRequest(context: HuntPhaseContext, flake: HuntFlake, attempt: number): PullRequest {
  const value = context.ledger.phase(context.id, flake.name, 'publish', attempt);
  if (!value || value.state !== 'completed') throw new Error('pull request is not published');
  return JSON.parse(value.verdict) as PullRequest;
}

async function requestJson(
  fetcher: typeof fetch, url: string, token: string,
): Promise<unknown> {
  const response = await fetcher(url, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!response.ok) throw new Error(`SonarCloud returned HTTP ${response.status}`);
  return response.json();
}

export async function pollGate(options: {
  project: string;
  commit: string;
  pullRequest: number;
  token?: string;
} & GateOptions): Promise<GateResult> {
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? Date.now;
  const wait = options.wait ?? ((milliseconds: number) =>
    new Promise((done) => setTimeout(done, milliseconds)));
  const started = now();
  let delay = 1000;
  let lastError: unknown;
  let listAnswered = false;
  let matchingAnalysis = false;
  while (now() - started < 10 * 60_000) {
    try {
      const query = new URLSearchParams({ project: options.project });
      const listed = await requestJson(fetcher,
        `https://sonarcloud.io/api/project_pull_requests/list?${query}`, options.token ?? '');
      listAnswered = true;
      const prs = (listed as { pullRequests?: Array<{ key: string; branch: string;
        analysisDate?: string; commit?: { sha?: string } }> }).pullRequests ?? [];
      const matching = prs.find((item) => item.key === String(options.pullRequest));
      const analyzedCommit = matching?.commit?.sha;
      if (matching?.analysisDate && analyzedCommit === options.commit) {
        matchingAnalysis = true;
        const statusQuery = new URLSearchParams({ projectKey: options.project,
          pullRequest: String(options.pullRequest) });
        const gateUrl = `https://sonarcloud.io/api/qualitygates/project_status?${statusQuery}`;
        const [gate, issueData] = await Promise.all([
          requestJson(fetcher, gateUrl, options.token ?? ''),
          requestJson(fetcher, `https://sonarcloud.io/api/issues/search?${new URLSearchParams({
            projectKeys: options.project, pullRequest: String(options.pullRequest),
            statuses: 'OPEN,CONFIRMED', additionalFields: '_all',
          })}`, options.token ?? ''),
        ]);
        const gateStatus = (gate as { projectStatus?: { status?: string;
          conditions?: unknown[] } }).projectStatus;
        const rawIssues = (issueData as { issues?: Array<{ rule: string; component: string;
          line?: number; message: string }> }).issues ?? [];
        const issues = rawIssues.map((issue) => ({ rule: issue.rule, component: issue.component,
          ...(issue.line === undefined ? {} : { line: issue.line }), message: issue.message }));
        if (gateStatus?.status === 'NONE') {
          await wait(delay);
          delay = Math.min(delay * 2, 30_000);
          continue;
        }
        return { status: gateStatus?.status === 'OK' ? 'OK' : 'ERROR',
          conditions: gateStatus?.conditions ?? [], issues };
      }
      await wait(delay);
      delay = Math.min(delay * 2, 30_000);
    } catch (error) {
      lastError = error;
      await wait(delay);
      delay = Math.min(delay * 2, 30_000);
    }
    if (now() - started >= 10 * 60_000) break;
  }
  if (lastError && (!listAnswered || matchingAnalysis)) {
    return {
      status: 'INTERRUPTED',
      conditions: ['SonarQube unavailable; run can be resumed'],
      issues: [],
    };
  }
  return { status: 'UNKNOWN', conditions: [], issues: [] };
}

function addComment(context: HuntPhaseContext, flake: HuntFlake, attempt: number,
  body: string): void {
  const config = context.ledger.getRun(context.id);
  if (!config?.publish) return;
  const driver = context.publisher ?? createPublisherDriver();
  const published = pullRequest(context, flake, attempt);
  const nameKey = createHash('sha256').update(flake.name).digest('hex').slice(0, 12);
  const marker = `<!-- coinflip:${context.id}:${nameKey}:${attempt} -->`;
  if (driver.hasComment(context.target, config.publish, published.number, marker)) return;
  driver.comment(context.target, config.publish, published.number, `${marker}\n${body}`);
}

export async function gatePhase(
  context: HuntPhaseContext, flake: HuntFlake, attempt: number, options: GateOptions = {},
): Promise<void> {
  const saved = terminal(context, flake, 'gate', attempt);
  if (saved) {
    try {
      const status = (JSON.parse(saved.verdict) as { status?: string }).status;
      const testOnly = context.ledger.phase(context.id, flake.name, 'inspect', attempt)
        ?.flags.includes('only test code changed');
      let outcome: 'pending' | 'fixed_in_test_code' | 'ready_for_review' | 'needs_you' =
        'pending';
      if (status === 'OK') outcome = testOnly ? 'fixed_in_test_code' : 'ready_for_review';
      else if (status === 'UNKNOWN') outcome = 'needs_you';
      context.ledger.setOutcome(context.id, flake.name, outcome);
    } catch { /* Preserve the current outcome for a malformed saved result. */ }
    return;
  }
  const publish = context.ledger.phase(context.id, flake.name, 'publish', attempt);
  if (!publish || publish.state !== 'completed' || !publish.commitId) return;
  const started = Date.now();
  const phase = record(flake, 'gate', attempt);
  context.ledger.setPhase(context.id, phase);
  try {
    await context.beforePhase?.('gate', flake, attempt);
    const project = context.ledger.getRun(context.id)?.sonarProject ?? '';
    const pr = pullRequest(context, flake, attempt);
    const result = await pollGate({ project, commit: publish.commitId, pullRequest: pr.number,
      token: process.env.SONAR_TOKEN, ...options });
    phase.commitId = publish.commitId;
    phase.verdict = JSON.stringify(result);
    phase.state = 'failed';
    if (result.status === 'OK') phase.state = 'completed';
    if (result.status === 'INTERRUPTED') phase.state = 'interrupted';
    if (result.status === 'OK') {
      addComment(context, flake, attempt, 'SonarQube quality gate passed. Ready for human review.');
    }
    await save(context, phase, started);
    if (result.status === 'INTERRUPTED') {
      throw new Error(`SonarQube unavailable; run ${context.id} can be resumed`);
    }
    const testOnly = context.ledger.phase(context.id, flake.name, 'inspect', attempt)
      ?.flags.includes('only test code changed');
    let outcome = 'pending' as 'pending' | 'fixed_in_test_code' | 'ready_for_review' | 'needs_you';
    if (result.status === 'OK') {
      outcome = testOnly ? 'fixed_in_test_code' : 'ready_for_review';
    } else if (result.status === 'UNKNOWN') {
      outcome = 'needs_you';
    }
    context.ledger.setOutcome(context.id, flake.name, outcome);
  } catch (error) {
    if (phase.state !== 'interrupted') {
      phase.state = 'running';
      phase.verdict = error instanceof Error ? error.message : String(error);
      await save(context, phase, started);
    }
    throw error;
  }
}

export function addGateFailureComment(
  context: HuntPhaseContext, flake: HuntFlake, attempt: number, verdict: string,
): void {
  const detail = escapeComment(gateFeedback(verdict)).slice(0, 4000);
  let status = 'unknown';
  try {
    status = (JSON.parse(verdict) as { status?: string }).status ?? status;
  } catch { /* Keep the status explicitly unknown for malformed ledger content. */ }
  addComment(context, flake, attempt,
    `SonarQube gate status ${status} after ${attempt} attempt(s). ` +
    'Pull request remains open.\n\n' +
    `Why: ${detail}\n\nNeeds a human review. Coinflip never merges.`);
}

function escapeComment(value: string): string {
  return escapeText(value.slice(0, 4000));
}

export function gateFeedback(verdict: string): string {
  try {
    const result = JSON.parse(verdict) as {
      status: string; conditions: unknown[]; issues: GateIssue[];
    };
    return JSON.stringify({ status: result.status, conditions: result.conditions,
      issues: result.issues.map((issue) => ({ rule: issue.rule, file: issue.component,
        line: issue.line ?? 'unknown', message: issue.message })) });
  } catch {
    return verdict;
  }
}
