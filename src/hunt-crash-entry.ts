import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { Ledger } from './ledger.js';
import { runHunt } from './hunt.js';
import { requireProgram } from './program-path.js';
import type { Executor } from './executor.js';
import type { PublisherDriver } from './phase-common.js';
import { processStartTime, writeWorkerRecord } from './worker-process.js';

const gitPath = requireProgram('git');

const [id, crashAt, recordPath] = process.argv.slice(2);
if (!id || !crashAt || !recordPath) throw new Error('missing crash harness arguments');

function event(value: string): void {
  appendFileSync(recordPath, `${value}\n`);
}

function waitForever(): Promise<void> {
  return new Promise(() => setInterval(() => undefined, 1000));
}

async function main(): Promise<void> {
  process.env.GEMINI_API_KEY = 'test-only-key';
  const target = resolve('package');
  const resuming = existsSync('resume.flag');
  let offset = 0;
  
  const executor: Executor = {
    execute: async (executorTarget, _runId, batch, iteration, testFile) => {
      if (!testFile) {
        event(`detect-${batch}-${iteration}`);
        return [{ name: 'bug.test.js :: flaky',
          outcome: iteration === 0 ? 'passed' : 'failed', reason: 'intermittent' }];
      }
      if (Number.parseInt(spawnSync(gitPath, ['-C', executorTarget, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).stdout.trim(), 10) === 1) {
        event(`control-${batch}-${iteration}`);
        if (crashAt === 'reproduce' && batch === 1 && iteration === 0 && !resuming) {
          event('control-waiting');
          await waitForever();
        }
        return [{ name: `${testFile} :: flaky`, outcome: 'failed', reason: 'original code' }];
      }
      event(`proof-${batch}-${iteration}`);
      if (crashAt === 'prove' && batch === 500000 && !existsSync('resume.flag')) {
        event('proof-waiting');
        await waitForever();
      }
      return [{ name: `${testFile} :: flaky`, outcome: 'passed' }];
    },
  };

  const ledger = new Ledger(resolve('.coinflip', 'ledger.sqlite'));
  const publishing = crashAt === 'publish' || crashAt === 'gate';
  const publisher: PublisherDriver = {
    originMatches: () => true,
    defaultBranch: () => 'main',
    findPullRequest: () => readFileSync(recordPath, 'utf8').includes('pr-created')
      ? { number: 9, url: 'https://example.invalid/9' } : undefined,
    push: (_target, branch) => event(`push-${branch}`),
    createPullRequest: () => {
      event('pr-created');
      if (crashAt === 'publish' && !resuming) process.kill(process.pid, 'SIGKILL');
      return { number: 9, url: 'https://example.invalid/9' };
    },
    hasComment: (_target, _repo, _number, marker) =>
      readFileSync(recordPath, 'utf8').includes(marker),
    comment: (_target, _repo, _number, body) => {
      event(body);
      if (crashAt === 'gate' && !resuming) process.kill(process.pid, 'SIGKILL');
    },
  };
  const options = {
    id, target, batches: 1, batchSize: 2, maxFlakes: 1, proveRuns: 3, ledger, executor,
    resume: resuming,
    ...(crashAt === 'monitoring' ? {
        minHours: 1,
        now: () => Date.now() + offset,
        wait: async () => { offset += 20 * 60 * 1000; }
    } : {}),
    ...(publishing ? { publish: 'owner/repo', sonarProject: 'owner_project',
      publisher, sonar: { fetcher: async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('project_pull_requests/list')) {
          const commit = ledger.phase(id, 'bug.test.js :: flaky', 'publish', 1)?.commitId;
          return new Response(JSON.stringify({ pullRequests: [{ key: '9', analysisDate: 'now',
            commit: { sha: commit } }] }));
        }
        if (url.includes('qualitygates/project_status')) {
          return new Response(JSON.stringify({ projectStatus: { status: 'OK', conditions: [] } }));
        }
        return new Response(JSON.stringify({ issues: [] }));
      } } } : {}),
    diagnoseCall: async () => {
      event('diagnose-call');
      if (crashAt === 'diagnose' && !resuming) await waitForever();
      return JSON.stringify({ cause: 'race', evidence: ['intermittent'],
        suggestedFix: 'make deterministic', category: 'race', file: 'bug.test.js' });
    },
    fixer: async ({ worktree }: { worktree: string }) => {
      event('fix-call');
      if (crashAt === 'fix' && !resuming) {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          detached: true, stdio: 'ignore',
        });
        if (!child.pid) throw new Error('fake worker did not start');
        child.unref();
        const startTime = processStartTime(child.pid);
        if (!startTime) throw new Error('fake worker start time unavailable');
        await mkdir(resolve('.coinflip', 'work', id), { recursive: true });
        await writeWorkerRecord(resolve('.coinflip', 'work', id, 'worker.json'), {
          pid: child.pid, startTime,
        });
        event(`worker-${child.pid}`);
        await waitForever();
      }
      await writeFile(join(worktree, 'package', 'bug.js'), 'export const value = 1;\n');
      return { status: 'finished' as const, output: '', changed: true, sessionId: 'fake' };
    },
    modelReview: async () => {
      event('inspect-call');
      if (crashAt === 'inspect' && !resuming) await waitForever();
      return { verdict: 'accept' as const, reason: 'approved', model: 'fake' };
    },
    beforePhase: async (phase: string) => { event(`phase-${phase}`); },
  };
  try {
    await runHunt(options);
  } finally {
    ledger.close();
  }
}

main().catch((error: unknown) => {
  const detail = error as NodeJS.ErrnoException & { stderr?: Buffer };
  event(`error-${error instanceof Error ? error.message : String(error)} ` +
    `${detail.stderr?.toString() ?? ''}`);
  process.exitCode = 1;
});
