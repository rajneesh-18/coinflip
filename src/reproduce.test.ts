import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Ledger } from './ledger.js';
import { reproduceTest } from './reproduce.js';
import { proveFix } from './prove.js';
import { withLedger, reproduceWith, setReproduced } from './test-helpers.js';

function recordFlaky(ledger: Ledger, id: string) {
  ledger.recordBatch(id, 0, [[{ name: 'bug.test.js :: flaky', outcome: 'failed' }], [{ name: 'bug.test.js :: flaky', outcome: 'passed' }]]);
}

test('reproduce step tries scope file then scope run and succeeds on file', async () => {
  await withLedger('reproduce-file', 1, 3, {}, async ({ ledger, directory }) => {
    recordFlaky(ledger, 'reproduce-file');
    const executor = {
      execute: async (_target: string, _id: string, _batch: number, _iteration: number, testFile?: string) => {
        if (testFile) {
          return [{ name: 'bug.test.js :: flaky', outcome: 'failed' as const, reason: 'failed' }];
        }
        return [{ name: 'other.test.js :: flaky', outcome: 'failed' as const, reason: 'failed' }];
      },
    };
    const result = await reproduceWith(executor, 'reproduce-file', 'bug.test.js :: flaky', 'bug.test.js', ledger, directory);
    assert.equal(result.succeeded, true);
    assert.equal(result.scope, 'file');
  });
});

test('reproduce step tries scope file, fails, then scope run and succeeds on run', async () => {
  await withLedger('reproduce-run', 1, 3, {}, async ({ ledger, directory }) => {
    recordFlaky(ledger, 'reproduce-run');
    const executor = {
      execute: async (_target: string, _id: string, _batch: number, _iteration: number, testFile?: string) => {
        if (testFile) {
          return [{ name: 'bug.test.js :: flaky', outcome: 'passed' as const }];
        }
        return [{ name: 'bug.test.js :: flaky', outcome: 'failed' as const, reason: 'failed' }];
      },
    };
    const result = await reproduceWith(executor, 'reproduce-run', 'bug.test.js :: flaky', 'bug.test.js', ledger, directory);
    assert.equal(result.succeeded, true);
    assert.equal(result.scope, 'run');
  });
});

test('reproduce step fails with could not reproduce when neither scope fails', async () => {
  await withLedger('reproduce-none', 1, 3, {}, async ({ ledger, directory }) => {
    recordFlaky(ledger, 'reproduce-none');
    const executor = {
      execute: async () => [{ name: 'bug.test.js :: flaky', outcome: 'passed' as const }],
    };
    const result = await reproduceWith(executor, 'reproduce-none', 'bug.test.js :: flaky', 'bug.test.js', ledger, directory);
    assert.equal(result.succeeded, false);
    assert.equal(result.reason, 'could not reproduce');
  });
});

test('proof calculation handles too rare to prove as needs_you', async () => {
  await withLedger('rare', 1, 1, {}, async ({ ledger, directory }) => {
    setReproduced(ledger, 'rare', 'bug.test.js :: flaky', { succeeded: true, scope: 'file', condition: 'normal', failures: 3, runs: 30 });
    const result = await proveFix({
      id: 'rare', testName: 'bug.test.js :: flaky', testFile: 'bug.test.js',
      target: directory, proveRuns: 3, batchSize: 1, ledger, originalFlakes: new Set(),
      executor: { execute: async () => [{ name: 'bug.test.js :: flaky', outcome: 'passed' }] },
      writeLog: async () => undefined,
    });
    assert.equal(result.passed, false);
    assert.equal(result.reason, 'too rare to prove');
  });
});

test('a test that fails in every tenth run gives 3 failures of 30 runs', async () => {
  await withLedger('every-tenth', 1, 10, {}, async ({ ledger, directory }) => {
    let callCount = 0;
    const executor = {
      execute: async () => {
        callCount += 1;
        const fail = callCount % 10 === 0;
        return [{ name: 'bug.test.js :: flaky', outcome: fail ? 'failed' as const : 'passed' as const, reason: fail ? 'failed' : undefined }];
      },
    };
    const result = await reproduceWith(executor, 'every-tenth', 'bug.test.js :: flaky', 'bug.test.js', ledger, directory);
    assert.equal(result.succeeded, true);
    assert.equal(result.failures, 3);
    assert.equal(result.runs, 30);
  });
});

test('a second call on the same ledger runs no batch again', async () => {
  await withLedger('second-call', 1, 3, {}, async ({ ledger, directory }) => {
    let calls = 0;
    const executor = {
      execute: async () => {
        calls += 1;
        return [{ name: 'bug.test.js :: flaky', outcome: 'failed' as const, reason: 'failed' }];
      },
    };
    const result1 = await reproduceWith(executor, 'second-call', 'bug.test.js :: flaky', 'bug.test.js', ledger, directory);
    assert.equal(result1.succeeded, true);
    const callsAfterFirst = calls;
    const result2 = await reproduceWith(executor, 'second-call', 'bug.test.js :: flaky', 'bug.test.js', ledger, directory);
    assert.equal(result2.succeeded, true);
    assert.equal(calls, callsAfterFirst);
  });
});
