import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from './ledger.js';
import { reproduceTest } from './reproduce.js';
import { proveFix } from './prove.js';
import { FakeExecutor } from './fake-executor.js';

test('reproduce step tries scope file then scope run and succeeds on file', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'coinflip-reproduce-file-'));
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  ledger.createRun('rep-file', directory, 'commit', false, 1, 3);
  ledger.recordBatch('rep-file', 0, [[{ name: 'bug.test.js :: flaky', outcome: 'failed' }], [{ name: 'bug.test.js :: flaky', outcome: 'passed' }]]);
  try {
    const executor = {
      execute: async (_target: string, _id: string, _batch: number, _iteration: number, testFile?: string) => {
        if (testFile) {
          return [{ name: 'bug.test.js :: flaky', outcome: 'failed' as const, reason: 'failed' }];
        }
        return [{ name: 'other.test.js :: flaky', outcome: 'failed' as const, reason: 'failed' }];
      },
    };
    const result = await reproduceTest({
      id: 'rep-file', testName: 'bug.test.js :: flaky', testFile: 'bug.test.js',
      target: directory, batchSize: 3, ledger, executor,
      writeLog: async () => undefined,
    });
    assert.equal(result.succeeded, true);
    assert.equal(result.scope, 'file');
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('reproduce step tries scope file, fails, then scope run and succeeds on run', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'coinflip-reproduce-run-'));
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  ledger.createRun('rep-run', directory, 'commit', false, 1, 3);
  ledger.recordBatch('rep-run', 0, [[{ name: 'bug.test.js :: flaky', outcome: 'failed' }], [{ name: 'bug.test.js :: flaky', outcome: 'passed' }]]);
  try {
    const executor = {
      execute: async (_target: string, _id: string, _batch: number, _iteration: number, testFile?: string) => {
        if (testFile) {
          return [{ name: 'bug.test.js :: flaky', outcome: 'passed' as const }];
        }
        return [{ name: 'bug.test.js :: flaky', outcome: 'failed' as const, reason: 'failed' }];
      },
    };
    const result = await reproduceTest({
      id: 'rep-run', testName: 'bug.test.js :: flaky', testFile: 'bug.test.js',
      target: directory, batchSize: 3, ledger, executor,
      writeLog: async () => undefined,
    });
    assert.equal(result.succeeded, true);
    assert.equal(result.scope, 'run');
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('reproduce step fails with could not reproduce when neither scope fails', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'coinflip-reproduce-none-'));
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  ledger.createRun('rep-none', directory, 'commit', false, 1, 3);
  ledger.recordBatch('rep-none', 0, [[{ name: 'bug.test.js :: flaky', outcome: 'failed' }], [{ name: 'bug.test.js :: flaky', outcome: 'passed' }]]);
  try {
    const executor = {
      execute: async () => [{ name: 'bug.test.js :: flaky', outcome: 'passed' as const }],
    };
    const result = await reproduceTest({
      id: 'rep-none', testName: 'bug.test.js :: flaky', testFile: 'bug.test.js',
      target: directory, batchSize: 3, ledger, executor,
      writeLog: async () => undefined,
    });
    assert.equal(result.succeeded, false);
    assert.equal(result.reason, 'could not reproduce');
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('proof calculation handles too rare to prove as needs_you', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'coinflip-rare-'));
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  ledger.createRun('rare', directory, 'commit', false, 1, 1);
  ledger.setPhase('rare', {
    testName: 'bug.test.js :: flaky', phase: 'reproduce', state: 'completed', attempts: 1,
    beforeCount: 1, afterCount: 3, verdict: JSON.stringify({ succeeded: true, scope: 'file', condition: 'normal', failures: 3, runs: 30 }),
    flags: [], model: 'none', durationMs: 0,
  });
  try {
    const result = await proveFix({
      id: 'rare', testName: 'bug.test.js :: flaky', testFile: 'bug.test.js',
      target: directory, proveRuns: 3, batchSize: 1, ledger, originalFlakes: new Set(),
      executor: { execute: async () => [{ name: 'bug.test.js :: flaky', outcome: 'passed' }] },
      writeLog: async () => undefined,
    });
    assert.equal(result.passed, false);
    assert.equal(result.reason, 'too rare to prove');
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a test that fails in every tenth run gives 3 failures of 30 runs', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'coinflip-every-tenth-'));
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  ledger.createRun('tenth', directory, 'commit', false, 1, 10);
  try {
    let callCount = 0;
    const executor = {
      execute: async () => {
        callCount += 1;
        const fail = callCount % 10 === 0;
        return [{ name: 'bug.test.js :: flaky', outcome: fail ? 'failed' as const : 'passed' as const, reason: fail ? 'failed' : undefined }];
      },
    };
    const result = await reproduceTest({
      id: 'tenth', testName: 'bug.test.js :: flaky', testFile: 'bug.test.js',
      target: directory, batchSize: 1, ledger, executor,
      writeLog: async () => undefined,
    });
    assert.equal(result.succeeded, true);
    assert.equal(result.failures, 3);
    assert.equal(result.runs, 30);
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a second call on the same ledger runs no batch again', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'coinflip-second-call-'));
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  ledger.createRun('second', directory, 'commit', false, 1, 3);
  try {
    let calls = 0;
    const executor = {
      execute: async () => {
        calls += 1;
        return [{ name: 'bug.test.js :: flaky', outcome: 'failed' as const, reason: 'failed' }];
      },
    };
    const result1 = await reproduceTest({
      id: 'second', testName: 'bug.test.js :: flaky', testFile: 'bug.test.js',
      target: directory, batchSize: 3, ledger, executor,
      writeLog: async () => undefined,
    });
    assert.equal(result1.succeeded, true);
    const callsAfterFirst = calls;
    const result2 = await reproduceTest({
      id: 'second', testName: 'bug.test.js :: flaky', testFile: 'bug.test.js',
      target: directory, batchSize: 3, ledger, executor,
      writeLog: async () => undefined,
    });
    assert.equal(result2.succeeded, true);
    assert.equal(calls, callsAfterFirst);
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
