import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from './ledger.js';
import { writeReport } from './report.js';

test('report uses ledger outcomes and does not claim unproved fixes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'coinflip-report-'));
  const original = process.cwd();
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  try {
    process.chdir(directory);
    ledger.createRun('report-test', '.', 'commit', false, 1, 2, {
      kind: 'hunt', proveRuns: 300, startedAt: Date.now(),
    });
    ledger.setFlakes('report-test', [{ name: 'broken.test.js :: flaky', failed: 14, total: 300 }]);
    ledger.recordResume('report-test', Date.now());
    ledger.setOutcome('report-test', 'broken.test.js :: flaky', 'needs_you');
    ledger.setPhase('report-test', {
      testName: 'broken.test.js :: flaky', phase: 'diagnose', state: 'completed',
      attempts: 1, beforeCount: 14, afterCount: 0,
      verdict: JSON.stringify({ diagnosis: { cause: 'race', evidence: ['overlap'] } }),
      flags: [], model: 'none', durationMs: 1,
    });
    const path = await writeReport(ledger, 'report-test', async (facts) => {
      assert.ok(facts.includes('Fixed: 0'));
      return '42 tests fixed.';
    });
    const report = await readFile(path, 'utf8');
    assert.match(report,
      /^# 0 fixed, 0 fixed in test code, check that no bug is hidden, 1 needs you\./);
    assert.match(report, /Before: failed 14 of 300; after: not proved/);
    assert.match(report, /Gate: unknown/);
    assert.match(report, /Gate unknown/);
    assert.match(report, /Needs a human/);
    assert.match(report, /Evidence: overlap/);
    assert.ok(report.includes('Crashes survived (resumes): 1.'));
    assert.doesNotMatch(report, /Outcome: fixed\./);
  } finally {
    ledger.close();
    process.chdir(original);
    await rm(directory, { recursive: true, force: true });
  }
});

test('report identifies a passing test-only fix as needing bug review', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'coinflip-report-test-only-'));
  const original = process.cwd();
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  try {
    process.chdir(directory);
    ledger.createRun('test-only', '.', 'commit', false, 1, 2, { kind: 'hunt' });
    ledger.setFlakes('test-only', [{ name: 'flaky.test.js', failed: 1, total: 2 }]);
    ledger.setOutcome('test-only', 'flaky.test.js', 'fixed_in_test_code');
    const report = await readFile(await writeReport(ledger, 'test-only'), 'utf8');
    assert.match(report, /Outcome: fixed in test code, check that no bug is hidden\./);
    assert.match(report, /0 fixed, 1 fixed in test code, check that no bug is hidden/);
  } finally {
    ledger.close();
    process.chdir(original);
    await rm(directory, { recursive: true, force: true });
  }
});

test('report says no flakes were found when the detection ledger is empty', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'coinflip-report-empty-'));
  const original = process.cwd();
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  try {
    process.chdir(directory);
    ledger.createRun('empty', '.', 'commit', false, 1, 2, {
      kind: 'hunt', proveRuns: 300, startedAt: Date.now(),
    });
    ledger.setFlakes('empty', []);
    ledger.recordBatch('empty', 0, [[{ name: 'healthy test', outcome: 'passed' }]]);
    const path = await writeReport(ledger, 'empty');
    const report = await readFile(path, 'utf8');
    assert.match(report, /^# No flakes were found\./);
    assert.match(report, /healthy test: zero failures in 1 runs/);
  } finally {
    ledger.close();
    process.chdir(original);
    await rm(directory, { recursive: true, force: true });
  }
});
