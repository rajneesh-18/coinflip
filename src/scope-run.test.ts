import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from './ledger.js';
import { proveFix } from './prove.js';
import { FakeExecutor } from './fake-executor.js';

test('do-nothing fix for a test that fails only in scope "run" is rejected', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'coinflip-scope-run-'));
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  ledger.createRun('rep-run', directory, 'commit', false, 1, 3);
  ledger.setPhase('rep-run', {
    testName: 'bug.test.js :: flaky', phase: 'reproduce', state: 'completed', attempts: 1,
    beforeCount: 1, afterCount: 3, verdict: JSON.stringify({ succeeded: true, scope: 'run', condition: 'normal', failures: 3, runs: 100 }),
    flags: [], model: 'none', durationMs: 0,
  });

  try {
    const result = await proveFix({
      id: 'rep-run', testName: 'bug.test.js :: flaky', testFile: 'bug.test.js',
      target: directory, proveRuns: 10, batchSize: 1, ledger, originalFlakes: new Set(),
      executor: { execute: async () => [{ name: 'bug.test.js :: flaky', outcome: 'failed' }] },
    });
    assert.equal(result.passed, false);
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('do-nothing fix for a test that fails only in scope "run" is rejected on attempt 2', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'coinflip-scope-run-2-'));
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  ledger.createRun('rep-run-2', directory, 'commit', false, 2, 3);
  ledger.setPhase('rep-run-2', {
    testName: 'bug.test.js :: flaky', phase: 'reproduce', state: 'completed', attempts: 1,
    beforeCount: 1, afterCount: 3, verdict: JSON.stringify({ succeeded: true, scope: 'run', condition: 'normal', failures: 3, runs: 100 }),
    flags: [], model: 'none', durationMs: 0,
  });

  try {
    const result = await proveFix({
      id: 'rep-run-2', attempt: 2, testName: 'bug.test.js :: flaky', testFile: 'bug.test.js',
      target: directory, proveRuns: 10, batchSize: 1, ledger, originalFlakes: new Set(),
      executor: { execute: async () => [{ name: 'bug.test.js :: flaky', outcome: 'failed' }] },
    });
    assert.equal(result.passed, false);
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
