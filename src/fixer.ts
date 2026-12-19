import { accessSync, constants } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { workerRecordPath } from './worker-process.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  createShellSubagentProfile, FileSubagentSessionStore, SubagentSupervisor,
} from '@future-agi/omega-core';
import type { LocalSandbox } from '@future-agi/omega-core';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

export interface FixResult {
  status: 'finished' | 'failed' | 'connection_lost' | 'timed_out' | 'usage_limit' | 'rate_limited' | 'permission_denied';
  output: string;
  changed: boolean;
  sessionId: string;
  finalText?: string;
  tokenUsage?: string;
  modelRequests?: number;
}

export function findTirion(): string {
  const candidates = [join(homedir(), '.local', 'bin', 'tirion')];
  for (const directory of ['/usr/bin', '/usr/local/bin', '/bin', '/opt/homebrew/bin']) {
    candidates.push(join(directory, 'tirion'));
  }
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Continue only through the prescribed fixed locations.
    }
  }
  throw new Error('tirion executable not found in fixed locations');
}

function minimalEnvironment(): Record<string, string> {
  return {
    HOME: homedir(), LANG: process.env.LANG ?? 'C.UTF-8', TERM: process.env.TERM ?? 'dumb',
    PATH: '/usr/local/bin:/usr/bin:/bin',
  };
}

function resultMetadata(stdout: string):
  Pick<FixResult, 'finalText' | 'tokenUsage' | 'modelRequests'> {
  try {
    const value = JSON.parse(stdout) as Record<string, unknown>;
    const finalText = typeof value.final_text === 'string' ? value.final_text : undefined;
    const usage = value.token_usage ?? value.usage;
    const tokenUsage = usage === undefined ? undefined : JSON.stringify(usage);
    const modelSteps = value.model_steps;
    const requests = value.model_requests ?? value.num_model_requests ?? modelSteps;
    const modelRequests = Number.isSafeInteger(requests) && Number(requests) >= 0
      ? Number(requests) : undefined;
    return { finalText, tokenUsage, modelRequests };
  } catch {
    return {};
  }
}

function checkLimit(stdout: string, stderr: string): 'rate_limited' | 'usage_limit' | undefined {
  let errorText = stderr;
  try {
    const result = JSON.parse(stdout) as Record<string, unknown>;
    const errorFields = [
      result.error,
      result.errors,
      result.message,
      result.reason,
      result.detail,
      result.details,
    ];
    errorText = `${stderr} ${errorFields.map((f) => JSON.stringify(f ?? '')).join(' ')}`;
  } catch {
    // ignore non-json stdout
  }
  if (/per minute|rate limited/i.test(errorText)) {
    return 'rate_limited';
  }
  if (/usage limit|quota exhausted|resource_exhausted/i.test(errorText)) {
    return 'usage_limit';
  }
  return undefined;
}

function hasUsageLimit(stdout: string, stderr: string): boolean {
  return checkLimit(stdout, stderr) === 'usage_limit';
}

function isPermissionDenied(stdout: string, code?: number): boolean {
  try {
    const value = JSON.parse(stdout) as {
      exit_classification?: string;
      permissions?: { denied?: number };
    };
    if (value.exit_classification === 'permission_fail') {
      return true;
    }
    if (code === 1 && typeof value.permissions === 'object' && value.permissions !== null && Number(value.permissions.denied) > 0) {
      return true;
    }
  } catch {}
  return false;
}

export interface RunFixerOptions {
  runId: string;
  worktree: string;
  briefPath: string;
  timeoutSeconds: number;
  changed: () => Promise<boolean>;
  sandbox: LocalSandbox;
  programPath?: string;
  sessionStorePath?: string;
  providerProfile?: string;
  baseModel?: string;
}

export async function runFixer(options: RunFixerOptions): Promise<FixResult> {
  const command = options.programPath ?? findTirion();
  const args = [
    '--prompt', `@${options.briefPath}`, '--cd', options.worktree,
    '--format', 'result-json', '--timeout', String(options.timeoutSeconds),
    '--max-model-requests', '40', '--access', 'workspace',
    '--shell-sandbox', 'required', '--prompt-permission-mode', 'fail-on-ask',
  ];
  if (options.providerProfile) args.push('--build-provider-profile', options.providerProfile);
  if (options.baseModel) args.push('--build-base-model', options.baseModel);
  const wrapper = fileURLToPath(new URL('./worker-wrapper.js', import.meta.url));
  const profile = createShellSubagentProfile({
    id: 'coinflip-fixer', name: 'Coinflip Fixer', runtime: 'shell',
    command: process.execPath,
    args: [wrapper, workerRecordPath(options.runId), command, ...args],
    cwd: options.worktree, env: minimalEnvironment(), timeoutMs: options.timeoutSeconds * 1000,
  });
  const sessionStorePath = resolve(options.sessionStorePath ?? join(
    '.coinflip', 'work', options.runId, 'subagent-sessions.jsonl',
  ));
  await mkdir(join(sessionStorePath, '..'), { recursive: true });
  const store = new FileSubagentSessionStore(sessionStorePath);
  const supervisor = new SubagentSupervisor({ store });
  try {
    const session = await supervisor.start({
      task: `Repair test based on ${options.briefPath}`, profile,
      sandbox: options.sandbox, timeoutMs: options.timeoutSeconds * 1000,
      cwd: options.worktree, env: minimalEnvironment(),
    });
    const finished = await supervisor.wait(session.id);
    const stdout = finished.result?.stdout ?? '';
    const metadata = resultMetadata(stdout);
    const output = [stdout, finished.result?.stderr ?? '',
      finished.error ?? ''].filter(Boolean).join('\n');
    const code = finished.result?.exitCode;
    const limit = checkLimit(stdout, finished.result?.stderr ?? '');
    if (isPermissionDenied(finished.result?.stdout ?? '', code)) {
      const changed = await options.changed();
      const early = changed ? '\nworker stopped early' : '';
      return { status: changed ? 'failed' : 'permission_denied', output: `${output}${early}`, changed, sessionId: session.id, ...metadata };
    }
    if (limit === 'rate_limited') {
      return { status: 'rate_limited', output, changed: false, sessionId: session.id, ...metadata };
    }
    if (limit === 'usage_limit') {
      return { status: 'usage_limit', output, changed: false, sessionId: session.id, ...metadata };
    }
    if (code === 75) {
      return { status: 'connection_lost', output, changed: false, sessionId: session.id, ...metadata };
    }
    if (code === 137 || code === 143 || finished.result?.timedOut === true ||
        finished.status === 'timed_out' || finished.status === 'cancelled') {
      return { status: 'timed_out', output, changed: false, sessionId: session.id, ...metadata };
    }
    if (code !== 0 || finished.status !== 'succeeded') {
      const changed = code === 1 ? await options.changed() : false;
      const early = code === 1 && changed ? '\nworker stopped early' : '';
      return { status: 'failed', output: `${output}${early}`, changed, sessionId: session.id, ...metadata };
    }
    const changed = await options.changed();
    return { status: changed ? 'finished' : 'failed', output, changed,
      sessionId: session.id, ...metadata };
  } finally {
    supervisor.dispose();
  }
}

