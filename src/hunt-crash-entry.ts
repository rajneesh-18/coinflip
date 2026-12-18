import { appendFileSync, existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { Ledger } from './ledger.js';
import { runHunt } from './hunt.js';
import type { Executor } from './executor.js';
import { processStartTime, writeWorkerRecord } from './worker-process.js';

const [id, crashAt, recordPath] = process.argv.slice(2);
if (!id || !crashAt || !recordPath) throw new Error('missing crash harness arguments');

function event(value: string): void {
  appendFileSync(recordPath, `${value}\n`);
}

function waitForever(): Promise<void> {
  return new Promise(() => setInterval(() => undefined, 1000));
}

const executor: Executor = {
  execute: async (_target, _runId, batch, iteration, testFile) => {
    if (!testFile) {
      event(`detect-${batch}-${iteration}`);
      return [{ name: 'bug.test.js :: flaky',
        outcome: iteration === 0 ? 'passed' : 'failed', reason: 'intermittent' }];
    }
    event(`proof-${batch}-${iteration}`);
    if (crashAt === 'prove' && batch === 1 && !existsSync('resume.flag')) {
      event('proof-waiting');
      await waitForever();
    }
    return [{ name: `${testFile} :: flaky`, outcome: 'passed' }];
  },
};

async function main(): Promise<void> {
  process.env.GEMINI_API_KEY = 'test-only-key';
  const target = resolve('package');
  const resuming = existsSync('resume.flag');
  const ledger = new Ledger(resolve('.coinflip', 'ledger.sqlite'));
  const options = {
    id, target, batches: 1, batchSize: 2, maxFlakes: 1, proveRuns: 3, ledger, executor,
    resume: resuming,
    diagnoseCall: async () => {
      event('diagnose-call');
      if (crashAt === 'diagnose' && !resuming) await waitForever();
      return JSON.stringify({ cause: 'race', evidence: ['intermittent'],
        suggestedFix: 'make deterministic', category: 'race' });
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
