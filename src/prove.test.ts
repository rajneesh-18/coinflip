import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from './ledger.js';
import { proveFix, type ProofResult } from './prove.js';
import { withLedger, setReproduced } from './test-helpers.js';
import type { Executor } from './executor.js';

async function proveWith(ledger: Ledger, directory: string, changes: Omit<Parameters<typeof proveFix>[0], 'target' | 'writeLog' | 'ledger' | 'originalFlakes'> & { executor?: Executor; originalFlakes?: Set<string> }): Promise<ProofResult> {
  const options: Parameters<typeof proveFix>[0] = {
    target: directory,
    originalFlakes: changes.originalFlakes ?? new Set<string>(),
    writeLog: async () => undefined,
    ledger,
    ...changes,
  };
  return await proveFix(options);
}

test('proof normalizes identities and exempts all detected failures', async () => {
  await withLedger('proof-identities', 1, 1, {}, async ({ ledger, directory }) => {
    setReproduced(ledger, 'proof-identities', 'a.test.js :: fixed', { succeeded: true, scope: 'file', condition: 'normal', failures: 1, runs: 1 });
    ledger.recordBatch('proof-identities', 0, [[
      { name: 'a.test.js :: fixed', outcome: 'passed' },
      { name: 'a.test.js :: fixed', outcome: 'failed' },
      { name: 'a.test.js :: intermittent', outcome: 'passed' },
      { name: 'a.test.js :: intermittent', outcome: 'failed' },
      { name: 'a.test.js :: always-fails', outcome: 'failed' },
      { name: 'a.test.js :: always-fails', outcome: 'failed' },
    ]]);
    const originalFlakes = new Set(ledger.detectedFailures('proof-identities').map((item) => item.name));
    const result = await proveWith(ledger, directory, {
      id: 'proof-identities', testName: 'a.test.js :: fixed', testFile: 'package/a.test.js',
      proveRuns: 1, batchSize: 1, originalFlakes,
      executor: { execute: async () => [
        { name: 'package/a.test.js :: fixed', outcome: 'passed' },
        { name: 'package/a.test.js :: intermittent', outcome: 'failed' },
        { name: 'package/a.test.js :: always-fails', outcome: 'failed' },
      ] },
    });
    assert.equal(result.passed, true);
    assert.deepEqual(ledger.proofResults('proof-identities', 'a.test.js :: fixed', 1)
      .map((item) => item.name), [
      'a.test.js :: always-fails', 'a.test.js :: fixed', 'a.test.js :: intermittent',
    ]);
  });
});

test('failed proof counts use the requested attempt number', async () => {
  await withLedger('proof-attempts', 1, 1, {}, async ({ ledger, directory }) => {
    setReproduced(ledger, 'proof-attempts', 'a.test.js :: fixed', { succeeded: true, scope: 'file', condition: 'normal', failures: 1, runs: 1 });
    const result = await proveWith(ledger, directory, {
      id: 'proof-attempts', testName: 'a.test.js :: fixed', testFile: 'a.test.js',
      proveRuns: 1, batchSize: 1, attempt: 2,
      executor: { execute: async () => [{
        name: 'a.test.js :: fixed', outcome: 'failed', reason: 'still broken',
      }] },
    });
    assert.equal(result.afterCount, 1);
    assert.match(result.reason, /still broken/);
    assert.equal(ledger.proofResults('proof-attempts', 'a.test.js :: fixed', 1).length, 0);
    assert.equal(ledger.proofResults('proof-attempts', 'a.test.js :: fixed', 2).length, 1);
  });
});

test('proof batches are recorded once and ignore previously flaky neighbors', async () => {
  await withLedger('proof', 1, 2, {}, async ({ ledger, directory }) => {
    setReproduced(ledger, 'proof', 'a.test.js :: fixed', { succeeded: true, scope: 'file', condition: 'normal', failures: 1, runs: 1 });
    ledger.recordBatch('proof', 0, [
      [{ name: 'a.test.js :: fixed', outcome: 'failed' },
        { name: 'a.test.js :: fixed', outcome: 'passed' }],
    ]);
    let calls = 0;
    const executor = {
      execute: async () => {
        calls += 1;
        return [
          { name: 'a.test.js :: fixed', outcome: 'passed' as const },
          { name: 'a.test.js :: old-flake', outcome: 'failed' as const },
        ];
      },
    };
    const options = {
      id: 'proof', testName: 'a.test.js :: fixed', testFile: 'a.test.js',
      proveRuns: 3, batchSize: 2, executor,
      originalFlakes: new Set(['a.test.js :: fixed', 'a.test.js :: old-flake']),
    };
    const result = await proveWith(ledger, directory, options);
    assert.equal(result.passed, true);
    assert.equal(result.runs, 3);
    assert.equal(result.beforeCount, 1);
    assert.equal(calls, 3);
    await proveWith(ledger, directory, options);
    assert.equal(calls, 3);
  });
});

test('3 failures in 30 runs with proveRuns 3 is too rare to prove and the executor is never called', async () => {
  await withLedger('rare-prove', 1, 1, {}, async ({ ledger, directory }) => {
    setReproduced(ledger, 'rare-prove', 'a.test.js :: flaky', { succeeded: true, scope: 'file', condition: 'normal', failures: 3, runs: 30 });
    let executorCalls = 0;
    const result = await proveWith(ledger, directory, {
      id: 'rare-prove', testName: 'a.test.js :: flaky', testFile: 'a.test.js',
      proveRuns: 3, batchSize: 1,
      executor: {
        execute: async () => {
          executorCalls += 1;
          return [{ name: 'a.test.js :: flaky', outcome: 'passed' }];
        },
      },
    });
    assert.equal(result.passed, false);
    assert.equal(result.reason, 'too rare to prove');
    assert.equal(executorCalls, 0);
  });
});

test('3 in 10 with proveRuns 30 makes exactly 20 runs under reproducing condition and 10 under normal', async () => {
  await withLedger('dist', 1, 1, {}, async ({ ledger, directory }) => {
    setReproduced(ledger, 'dist', 'a.test.js :: flaky', { succeeded: true, scope: 'file', condition: 'slow-disk', failures: 3, runs: 10 });
    const profileCounts: Record<string, number> = {};
    const result = await proveWith(ledger, directory, {
      id: 'dist', testName: 'a.test.js :: flaky', testFile: 'a.test.js',
      proveRuns: 30, batchSize: 10,
      executor: {
        execute: async (_target, _id, _batch, _iteration, _testFile, profile) => {
          const key = profile ?? 'normal';
          profileCounts[key] = (profileCounts[key] ?? 0) + 1;
          return [{ name: 'a.test.js :: flaky', outcome: 'passed' }];
        },
      },
    });
    assert.equal(result.passed, true);
    assert.equal(result.failingRuns, 20);
    assert.equal(result.normalRuns, 10);
    assert.equal(result.runs, 30);
    assert.equal(profileCounts['slow-disk'], 20);
    assert.equal(profileCounts['normal'], 10);
  });
});

test('one infrastructure iteration is made up and the proof still passes', async () => {
  await withLedger('infra', 1, 1, {}, async ({ ledger, directory }) => {
    setReproduced(ledger, 'infra', 'a.test.js :: flaky', { succeeded: true, scope: 'file', condition: 'normal', failures: 9, runs: 10 });
    const result = await proveWith(ledger, directory, {
      id: 'infra', testName: 'a.test.js :: flaky', testFile: 'a.test.js',
      proveRuns: 3, batchSize: 2,
      executor: {
        execute: async (_target, _id, batch, iteration) => {
          if (batch === 0 && iteration === 0) {
            throw new Error('infrastructure timeout');
          }
          return [{ name: 'a.test.js :: flaky', outcome: 'passed' }];
        },
      },
    });
    assert.equal(result.passed, true);
    assert.equal(result.runs, 3);
  });
});

test('an unchanged fix whose test fails only when no test file is given is rejected on attempt 1 and on attempt 2', async () => {
  for (const attempt of [1, 2]) {
    await withLedger(`no-test-file-${attempt}`, attempt, 3, {}, async ({ ledger, directory }) => {
      setReproduced(ledger, `no-test-file-${attempt}`, 'bug.test.js :: flaky', { succeeded: true, scope: 'run', condition: 'normal', failures: 3, runs: 3 });
      const result = await proveWith(ledger, directory, {
        id: `no-test-file-${attempt}`, attempt, testName: 'bug.test.js :: flaky', testFile: 'bug.test.js',
        proveRuns: 3, batchSize: 1,
        executor: {
          execute: async (_target, _id, _batch, _iteration, testFile) => {
            if (!testFile) {
              return [{ name: 'bug.test.js :: flaky', outcome: 'failed', reason: 'fixed test failed' }];
            }
            return [{ name: 'bug.test.js :: flaky', outcome: 'passed' }];
          },
        },
      });
      assert.equal(result.passed, false);
      assert.match(result.reason, /fixed test failed/);
    });
  }
});
