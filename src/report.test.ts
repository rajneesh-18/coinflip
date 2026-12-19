import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from './ledger.js';
import { writeReport } from './report.js';
import { withReportLedger, setReproduced, setProof } from './test-helpers.js';

test('report uses ledger outcomes and does not claim unproved fixes', async () => {
  await withReportLedger(async ({ ledger }) => {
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
    assert.match(report, /Before: failed 14 of 300/);
    assert.match(report, /After: not proved/);
    assert.match(report, /Gate: not run/);
    assert.match(report, /^not published$/m);
    assert.doesNotMatch(report, /Gate unknown/);
    assert.match(report, /Outcome: needs human attention/);
    assert.match(report, /Outcome: needs human attention/);
    assert.ok(report.includes('Crashes survived (resumes): 1.'));
    assert.doesNotMatch(report, /Outcome: fixed\./);
  });
});

test('report handles reproduce and proof outcomes', async () => {
  await withReportLedger(async ({ ledger }) => {
    ledger.createRun('rep-test', '.', 'commit', false, 1, 2, { kind: 'hunt' });
    ledger.setFlakes('rep-test', [{ name: 'f.test.js', failed: 1, total: 2 }]);
    setReproduced(ledger, 'rep-test', 'f.test.js', { scope: 'run', condition: 'c', failures: 1, runs: 2 });
    setProof(ledger, 'rep-test', 'f.test.js', 'completed', 0, { failingRuns: 2, normalRuns: 1, condition: 'c' });
    const report = await readFile(await writeReport(ledger, 'rep-test'), 'utf8');
    assert.match(report, /Control: the original failed 1 of 2 runs under c with all test files\./);
    assert.match(report, /Proof: the repaired code failed 0 of 3 runs \(2 under c condition, 1 under normal condition\)\./);
    assert.match(report, /A fix that does nothing would pass this with a chance of about 25\.0%\./);
  });
});

test('report identifies a passing test-only fix as needing bug review', async () => {
  await withReportLedger(async ({ ledger }) => {
    ledger.createRun('test-only', '.', 'commit', false, 1, 2, { kind: 'hunt' });
    ledger.setFlakes('test-only', [{ name: 'flaky.test.js', failed: 1, total: 2 }]);
    ledger.setOutcome('test-only', 'flaky.test.js', 'fixed_in_test_code');
    const report = await readFile(await writeReport(ledger, 'test-only'), 'utf8');
    assert.match(report, /Outcome: fixed in test code; check for a hidden bug\./);
    assert.match(report, /0 fixed, 1 fixed in test code, check that no bug is hidden/);
  });
});

test('report says no flakes were found when the detection ledger is empty', async () => {
  await withReportLedger(async ({ ledger }) => {
    ledger.createRun('empty', '.', 'commit', false, 1, 2, {
      kind: 'hunt', proveRuns: 300, startedAt: Date.now(),
    });
    ledger.setFlakes('empty', []);
    ledger.recordBatch('empty', 0, [[{ name: 'healthy test', outcome: 'passed' }]]);
    const path = await writeReport(ledger, 'empty');
    const report = await readFile(path, 'utf8');
    assert.match(report, /^# No flakes were found\./);
    assert.match(report, /1 stable tests had no failures/);
  });
});

test('report cuts cause to first sentence across line breaks and includes evidence and zero failures fact', async () => {
  await withReportLedger(async ({ ledger }) => {
    ledger.createRun('cause-test', '.', 'commit', false, 1, 2, {
      kind: 'hunt', proveRuns: 300, startedAt: Date.now(),
    });
    ledger.setFlakes('cause-test', [{ name: 'broken.test.js :: complex', failed: 5, total: 300 }]);
    ledger.setOutcome('cause-test', 'broken.test.js :: complex', 'needs_you');
    ledger.setPhase('cause-test', {
      testName: 'broken.test.js :: complex', phase: 'diagnose', state: 'completed',
      attempts: 1, beforeCount: 5, afterCount: 0,
      verdict: JSON.stringify({ diagnosis: { cause: 'First sentence.\nSecond sentence.', evidence: ['some evidence'] } }),
      flags: [], model: 'none', durationMs: 1,
    });
    const report = await readFile(await writeReport(ledger, 'cause-test'), 'utf8');
    assert.match(report, /Cause: First sentence\./);
    assert.doesNotMatch(report, /Second sentence/);
    assert.match(report, /Evidence: some evidence/);
    assert.match(report, /Zero failures in 300 runs means a failure rate probably below 0\.01 \(95% confidence\), not zero\./);
  });
});

test('report uses monitoring stats as before-count when flake is not in savedFlakes', async () => {
  await withReportLedger(async ({ ledger }) => {
    ledger.createRun('m-test', '.', 'commit', false, 1, 2, { kind: 'hunt' });
    // Simulate monitoring flake
    ledger.recordMonitoringBatch('m-test', 0, [
      { branch: 'original', rows: [[{ name: 'm.test.js', outcome: 'failed' }, { name: 'm.test.js', outcome: 'failed' }, { name: 'm.test.js', outcome: 'passed' }]] }
    ]);
    
    // No saved flakes (or rather, a flake with 0/0 initial counts so monitoring is used)
    ledger.setFlakes('m-test', [{ name: 'm.test.js', failed: 0, total: 0 }]);
    
    const report = await readFile(await writeReport(ledger, 'm-test'), 'utf8');
    assert.match(report, /Before: failed 2 of 3\./);
  });
});

async function makeLedgerReport(ledger: Ledger, runId: string): Promise<string> {
  return await readFile(await writeReport(ledger, runId), 'utf8');
}

test('report proof details', async () => {
  await withReportLedger(async ({ ledger }) => {

    // 2. Failed control ("could not reproduce", no chance line)
    ledger.createRun('failed-control', '.', 'commit', false, 1, 2, { kind: 'hunt' });
    ledger.setFlakes('failed-control', [{ name: 'f.test.js', failed: 1, total: 2 }]);
    setReproduced(ledger, 'failed-control', 'f.test.js', {}, { state: 'failed' });
    let report = await makeLedgerReport(ledger, 'failed-control');
    assert.match(report, /Control: could not reproduce/);
    assert.doesNotMatch(report, /A fix that does nothing/);

    // 3. Passed proof below 0.1% (control 9 of 10, failingRuns 20, normalRuns 10: "a chance of less than 0.1%")
    ledger.createRun('passed-proof', '.', 'commit', false, 1, 2, { kind: 'hunt' });
    ledger.setFlakes('passed-proof', [{ name: 'f.test.js', failed: 9, total: 10 }]);
    setReproduced(ledger, 'passed-proof', 'f.test.js', { scope: 'file', condition: 'c', failures: 9, runs: 10 });
    setProof(ledger, 'passed-proof', 'f.test.js', 'completed', 0, { failingRuns: 20, normalRuns: 10, condition: 'c' });
    report = await makeLedgerReport(ledger, 'passed-proof');
    assert.match(report, /Control: the original failed 9 of 10 runs under c with the file of the test\./);
    assert.match(report, /A fix that does nothing would pass this with a chance of less than 0\.1%/);

    // 4. Failed proof (state 'failed', afterCount 1: no chance line)
    ledger.createRun('failed-proof', '.', 'commit', false, 1, 2, { kind: 'hunt' });
    ledger.setFlakes('failed-proof', [{ name: 'f.test.js', failed: 1, total: 2 }]);
    setReproduced(ledger, 'failed-proof', 'f.test.js', { condition: 'c', failures: 1, runs: 2 });
    setProof(ledger, 'failed-proof', 'f.test.js', 'failed', 1, { failingRuns: 20, normalRuns: 10, condition: 'c' });
    report = await makeLedgerReport(ledger, 'failed-proof');
    assert.doesNotMatch(report, /A fix that does nothing/);

    // 4b. Failed proof (state 'failed', afterCount 0)
    ledger.createRun('failed-proof-2', '.', 'commit', false, 1, 2, { kind: 'hunt' });
    ledger.setFlakes('failed-proof-2', [{ name: 'f.test.js', failed: 1, total: 2 }]);
    setReproduced(ledger, 'failed-proof-2', 'f.test.js', { condition: 'c', failures: 1, runs: 2 });
    setProof(ledger, 'failed-proof-2', 'f.test.js', 'failed', 0, { failingRuns: 20, normalRuns: 10, condition: 'c' });
    report = await makeLedgerReport(ledger, 'failed-proof-2');
    assert.doesNotMatch(report, /A fix that does nothing/);

    // 6. Too rare
    ledger.createRun('too-rare', '.', 'commit', false, 1, 2, { kind: 'hunt' });
    ledger.setFlakes('too-rare', [{ name: 'f.test.js', failed: 0, total: 2 }]);
    setProof(ledger, 'too-rare', 'f.test.js', 'completed', 0, { reason: 'too rare to prove' });
    report = await makeLedgerReport(ledger, 'too-rare');
    assert.match(report, /Proof: not run, the failure is too rare to prove a fix\./);

    // 7. Old ledger (plain text proof verdict, no reproduce record)
    ledger.createRun('old-ledger', '.', 'commit', false, 1, 2, { kind: 'hunt' });
    ledger.setFlakes('old-ledger', [{ name: 'f.test.js', failed: 1, total: 2 }]);
    ledger.setPhase('old-ledger', {
      testName: 'f.test.js', phase: 'prove', state: 'completed',
      attempts: 1, beforeCount: 1, afterCount: 0,
      verdict: 'plain text', // Not JSON
      flags: [], model: 'none', durationMs: 1,
    });
    report = await makeLedgerReport(ledger, 'old-ledger');
    assert.match(report, /Before: failed 1/);
    assert.match(report, /After: failed 0/);
    assert.doesNotMatch(report, /Control:/);
    assert.doesNotMatch(report, /Proof:/);
    assert.doesNotMatch(report, /A fix that does nothing/);

    // 8. Monitoring
    ledger.createRun('monitoring-test', '.', 'commit', false, 1, 2, { kind: 'hunt' });
    ledger.setFlakes('monitoring-test', [{ name: 'm.test.js', failed: 0, total: 0 }]);
    ledger.recordMonitoringBatch('monitoring-test', 0, [
      { branch: 'original', rows: [[{ name: 'm.test.js', outcome: 'failed' }, { name: 'm.test.js', outcome: 'failed' }]] },
      { branch: 'm.test.js', rows: [] } // No completed runs for repaired
    ]);
    // Simulate infrastructure loss for repaired
    ledger.recordMonitoringBatch('monitoring-test', 1, [
        { branch: 'original', rows: [] },
        { branch: 'm.test.js', rows: [[{ name: '__infrastructure__', outcome: 'infrastructure' as any }]] }
    ]);
    
    report = await makeLedgerReport(ledger, 'monitoring-test');
    assert.match(report, /original failed 2 of 2, repaired no completed runs \(1 runs lost to infrastructure\)\./);

    // Add one run where the repaired branch has 2 passed rows of the test and one '__infrastructure__' row
    ledger.createRun('infrastructure-test-2', '.', 'commit', false, 1, 2, { kind: 'hunt' });
    ledger.setFlakes('infrastructure-test-2', [{ name: 'm.test.js', failed: 0, total: 0 }]);
    ledger.recordMonitoringBatch('infrastructure-test-2', 0, [
        { branch: 'original', rows: [[{ name: 'm.test.js', outcome: 'failed' }, { name: 'm.test.js', outcome: 'failed' }]] },
        { branch: 'm.test.js', rows: [[{ name: 'm.test.js', outcome: 'passed' }, { name: 'm.test.js', outcome: 'passed' }, { name: '__infrastructure__', outcome: 'infrastructure' as any }]] }
    ]);
    report = await makeLedgerReport(ledger, 'infrastructure-test-2');
    assert.match(report, /repaired failed 0 of 2 \(1 runs lost to infrastructure\)\./);
  });
});
