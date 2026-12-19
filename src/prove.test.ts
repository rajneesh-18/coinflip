import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from './ledger.js';
import { proveFix } from './prove.js';

test('proof normalizes identities and exempts all detected failures', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'coinflip-proof-identities-'));
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  ledger.createRun('identities', directory, 'commit', false, 1, 1);
  ledger.setPhase('identities', {
    testName: 'a.test.js :: fixed', phase: 'reproduce', state: 'completed', attempts: 1,
    beforeCount: 1, afterCount: 1, verdict: JSON.stringify({ succeeded: true, scope: 'file', condition: 'normal', failures: 1, runs: 1 }),
    flags: [], model: 'none', durationMs: 0,
  });
  ledger.recordBatch('identities', 0, [[
    { name: 'a.test.js :: fixed', outcome: 'passed' },
    { name: 'a.test.js :: fixed', outcome: 'failed' },
    { name: 'a.test.js :: intermittent', outcome: 'passed' },
    { name: 'a.test.js :: intermittent', outcome: 'failed' },
    { name: 'a.test.js :: always-fails', outcome: 'failed' },
    { name: 'a.test.js :: always-fails', outcome: 'failed' },
  ]]);
  try {
    const originalFlakes = new Set(ledger.detectedFailures('identities').map((item) => item.name));
    const result = await proveFix({
      id: 'identities', testName: 'a.test.js :: fixed', testFile: 'package/a.test.js',
      target: directory, proveRuns: 1, batchSize: 1, ledger, originalFlakes,
      executor: { execute: async () => [
        { name: 'package/a.test.js :: fixed', outcome: 'passed' },
        { name: 'package/a.test.js :: intermittent', outcome: 'failed' },
        { name: 'package/a.test.js :: always-fails', outcome: 'failed' },
      ] },
      writeLog: async () => undefined,
    });
    assert.equal(result.passed, true);
    assert.deepEqual(ledger.proofResults('identities', 'a.test.js :: fixed', 1)
      .map((item) => item.name), [
      'a.test.js :: always-fails', 'a.test.js :: fixed', 'a.test.js :: intermittent',
    ]);
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('failed proof counts use the requested attempt number', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'coinflip-proof-attempt-'));
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  ledger.createRun('attempts', directory, 'commit', false, 1, 1);
  ledger.setPhase('attempts', {
    testName: 'a.test.js :: fixed', phase: 'reproduce', state: 'completed', attempts: 1,
    beforeCount: 1, afterCount: 1, verdict: JSON.stringify({ succeeded: true, scope: 'file', condition: 'normal', failures: 1, runs: 1 }),
    flags: [], model: 'none', durationMs: 0,
  });
  try {
    const result = await proveFix({
      id: 'attempts', testName: 'a.test.js :: fixed', testFile: 'a.test.js',
      target: directory, proveRuns: 1, batchSize: 1, ledger,
      originalFlakes: new Set(), attempt: 2,
      executor: { execute: async () => [{
        name: 'a.test.js :: fixed', outcome: 'failed', reason: 'still broken',
      }] },
      writeLog: async () => undefined,
    });
    assert.equal(result.afterCount, 1);
    assert.match(result.reason, /still broken/);
    assert.equal(ledger.proofResults('attempts', 'a.test.js :: fixed', 1).length, 0);
    assert.equal(ledger.proofResults('attempts', 'a.test.js :: fixed', 2).length, 1);
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('proof batches are recorded once and ignore previously flaky neighbors', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'coinflip-proof-'));
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  ledger.createRun('proof', directory, 'commit', false, 1, 2);
  ledger.setPhase('proof', {
    testName: 'a.test.js :: fixed', phase: 'reproduce', state: 'completed', attempts: 1,
    beforeCount: 1, afterCount: 1, verdict: JSON.stringify({ succeeded: true, scope: 'file', condition: 'normal', failures: 1, runs: 1 }),
    flags: [], model: 'none', durationMs: 0,
  });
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
  try {
    const options = {
      id: 'proof', testName: 'a.test.js :: fixed', testFile: 'a.test.js',
      target: directory, proveRuns: 3, batchSize: 2, ledger, executor,
      originalFlakes: new Set(['a.test.js :: fixed', 'a.test.js :: old-flake']),
      writeLog: async () => undefined,
    };
    const result = await proveFix(options);
    assert.equal(result.passed, true);
    assert.equal(result.runs, 3);
    assert.equal(result.beforeCount, 1);
    assert.equal(calls, 3);
    await proveFix(options);
    assert.equal(calls, 3);
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('3 failures in 30 runs with proveRuns 3 is too rare to prove and the executor is never called', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'coinflip-rare-prove-'));
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  ledger.createRun('rare-prove', directory, 'commit', false, 1, 1);
  ledger.setPhase('rare-prove', {
    testName: 'a.test.js :: flaky', phase: 'reproduce', state: 'completed', attempts: 1,
    beforeCount: 1, afterCount: 3, verdict: JSON.stringify({ succeeded: true, scope: 'file', condition: 'normal', failures: 3, runs: 30 }),
    flags: [], model: 'none', durationMs: 0,
  });
  try {
    let executorCalls = 0;
    const result = await proveFix({
      id: 'rare-prove', testName: 'a.test.js :: flaky', testFile: 'a.test.js',
      target: directory, proveRuns: 3, batchSize: 1, ledger, originalFlakes: new Set(),
      executor: {
        execute: async () => {
          executorCalls += 1;
          return [{ name: 'a.test.js :: flaky', outcome: 'passed' }];
        },
      },
      writeLog: async () => undefined,
    });
    assert.equal(result.passed, false);
    assert.equal(result.reason, 'too rare to prove');
    assert.equal(executorCalls, 0);
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('3 in 10 with proveRuns 30 makes exactly 20 runs under reproducing condition and 10 under normal', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'coinflip-prove-dist-'));
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  ledger.createRun('dist', directory, 'commit', false, 1, 1);
  ledger.setPhase('dist', {
    testName: 'a.test.js :: flaky', phase: 'reproduce', state: 'completed', attempts: 1,
    beforeCount: 1, afterCount: 3, verdict: JSON.stringify({ succeeded: true, scope: 'file', condition: 'slow-disk', failures: 3, runs: 10 }),
    flags: [], model: 'none', durationMs: 0,
  });
  try {
    const profileCounts: Record<string, number> = {};
    const result = await proveFix({
      id: 'dist', testName: 'a.test.js :: flaky', testFile: 'a.test.js',
      target: directory, proveRuns: 30, batchSize: 10, ledger, originalFlakes: new Set(),
      executor: {
        execute: async (_target, _id, _batch, _iteration, _testFile, profile) => {
          const key = profile ?? 'normal';
          profileCounts[key] = (profileCounts[key] ?? 0) + 1;
          return [{ name: 'a.test.js :: flaky', outcome: 'passed' }];
        },
      },
      writeLog: async () => undefined,
    });
    assert.equal(result.passed, true);
    assert.equal(result.failingRuns, 20);
    assert.equal(result.normalRuns, 10);
    assert.equal(result.runs, 30);
    assert.equal(profileCounts['slow-disk'], 20);
    assert.equal(profileCounts['normal'], 10);
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('one infrastructure iteration is made up and the proof still passes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'coinflip-infra-made-up-'));
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  ledger.createRun('infra', directory, 'commit', false, 1, 1);
  ledger.setPhase('infra', {
    testName: 'a.test.js :: flaky', phase: 'reproduce', state: 'completed', attempts: 1,
    beforeCount: 1, afterCount: 1, verdict: JSON.stringify({ succeeded: true, scope: 'file', condition: 'normal', failures: 9, runs: 10 }),
    flags: [], model: 'none', durationMs: 0,
  });
  try {
    const result = await proveFix({
      id: 'infra', testName: 'a.test.js :: flaky', testFile: 'a.test.js',
      target: directory, proveRuns: 3, batchSize: 2, ledger, originalFlakes: new Set(),
      executor: {
        execute: async (_target, _id, batch, iteration) => {
          if (batch === 0 && iteration === 0) {
            throw new Error('infrastructure timeout');
          }
          return [{ name: 'a.test.js :: flaky', outcome: 'passed' }];
        },
      },
      writeLog: async () => undefined,
    });
    assert.equal(result.passed, true);
    assert.equal(result.runs, 3);
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an unchanged fix whose test fails only when no test file is given is rejected on attempt 1 and on attempt 2', async () => {
  for (const attempt of [1, 2]) {
    const directory = mkdtempSync(join(tmpdir(), `coinflip-no-test-file-${attempt}-`));
    const ledger = new Ledger(join(directory, 'ledger.sqlite'));
    ledger.createRun(`no-test-file-${attempt}`, directory, 'commit', false, attempt, 3);
    ledger.setPhase(`no-test-file-${attempt}`, {
      testName: 'bug.test.js :: flaky', phase: 'reproduce', state: 'completed', attempts: 1,
      beforeCount: 1, afterCount: 3, verdict: JSON.stringify({ succeeded: true, scope: 'run', condition: 'normal', failures: 3, runs: 3 }),
      flags: [], model: 'none', durationMs: 0,
    });
    try {
      const result = await proveFix({
        id: `no-test-file-${attempt}`, attempt, testName: 'bug.test.js :: flaky', testFile: 'bug.test.js',
        target: directory, proveRuns: 3, batchSize: 1, ledger, originalFlakes: new Set(),
        executor: {
          execute: async (_target, _id, _batch, _iteration, testFile) => {
            if (!testFile) {
              return [{ name: 'bug.test.js :: flaky', outcome: 'failed', reason: 'fixed test failed' }];
            }
            return [{ name: 'bug.test.js :: flaky', outcome: 'passed' }];
          },
        },
        writeLog: async () => undefined,
      });
      assert.equal(result.passed, false);
      assert.match(result.reason, /fixed test failed/);
    } finally {
      ledger.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }
});
