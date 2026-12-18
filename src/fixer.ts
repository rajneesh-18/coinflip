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
  status: 'finished' | 'failed' | 'connection_lost' | 'timed_out' | 'usage_limit';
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

function resultMetadata(stdout: string): Pick<FixResult, 'finalText' | 'tokenUsage' | 'modelRequests'> {
  try {
    const value = JSON.parse(stdout) as Record<string, unknown>;
    const finalText = typeof value.final_text === 'string' ? value.final_text : undefined;
    const usage = value.token_usage ?? value.usage;
    const tokenUsage = usage === undefined ? undefined : JSON.stringify(usage);
    const requests = value.model_requests ?? value.num_model_requests;
    const modelRequests = Number.isSafeInteger(requests) && Number(requests) >= 0
      ? Number(requests) : undefined;
    return { finalText, tokenUsage, modelRequests };
  } catch {
    return {};
  }
}

function hasUsageLimit(stdout: string, stderr: string): boolean {
  if (/usage limit|rate limit reached/i.test(stderr)) return true;
  try {
    const result = JSON.parse(stdout) as { error?: unknown; errors?: unknown };
    return /usage limit|rate limit reached/i.test(
      `${JSON.stringify(result.error ?? '')} ${JSON.stringify(result.errors ?? '')}`,
    );
  } catch {
    return false;
  }
}

export async function runFixer(options: {
  runId: string;
  worktree: string;
  briefPath: string;
  timeoutSeconds: number;
  changed: () => Promise<boolean>;
  sandbox: LocalSandbox;
  programPath?: string;
  sessionStorePath?: string;
}): Promise<FixResult> {
  const command = options.programPath ?? findTirion();
  const args = [
    '--prompt', `@${options.briefPath}`, '--cd', options.worktree,
    '--format', 'result-json', '--timeout', String(options.timeoutSeconds),
    '--max-model-requests', '40', '--access', 'workspace',
    '--shell-sandbox', 'required', '--prompt-permission-mode', 'fail-on-ask',
  ];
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
    if (hasUsageLimit(finished.result?.stdout ?? '', finished.result?.stderr ?? '')) {
      return { status: 'usage_limit', output, changed: false, sessionId: session.id };
    }
    if (code === 75) {
      return { status: 'connection_lost', output, changed: false, sessionId: session.id };
    }
    if (code === 137 || code === 143 || finished.result?.timedOut === true ||
        finished.status === 'timed_out' || finished.status === 'cancelled') {
      return { status: 'timed_out', output, changed: false, sessionId: session.id };
    }
    if (code !== 0 || finished.status !== 'succeeded') {
      const changed = code === 1 ? await options.changed() : false;
      const early = code === 1 && changed ? '\nworker stopped early' : '';
      return { status: 'failed', output: `${output}${early}`, changed, sessionId: session.id };
    }
    const changed = await options.changed();
    return { status: changed ? 'finished' : 'failed', output, changed,
      sessionId: session.id, ...metadata };
  } finally {
    supervisor.dispose();
  }
}

