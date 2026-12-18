import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from './ledger.js';
import { parseJUnit } from './junit.js';

test('batch idempotence and mixed outcome flake detection', () => {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-'));
  const ledger = new Ledger(join(directory, 'x.db'));
  ledger.createRun('r', '.', 'commit', false, 1, 2);
  ledger.recordBatch('r', 0, [
    [{ name: 'x', outcome: 'passed' }],
    [
      { name: 'x', outcome: 'failed' },
      { name: 'infra', outcome: 'infrastructure' },
    ],
  ]);
  ledger.recordBatch('r', 0, [[{ name: 'x', outcome: 'failed' }]]);
  assert.equal(ledger.progress('r').results, 3);
  const flaky = ledger.flaky('r');
  assert.equal(ledger.detectedFailures('r').length, 1);
  assert.equal(flaky.length, 1);
  assert.equal(flaky[0]?.name, 'x');
  assert.equal(flaky[0]?.failed, 1);
  assert.equal(flaky[0]?.total, 2);
  assert.equal(ledger.progress('r').batches, 1);
  ledger.close();
  rmSync(directory, { recursive: true, force: true });
});

test('failed half-way batch insert rolls back batch and prior results', () => {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-rollback-'));
  const ledger = new Ledger(join(directory, 'x.db'));
  ledger.createRun('r', '.', 'commit', false, 1, 2);
  assert.throws(() => ledger.recordBatch('r', 0, [
    [{ name: 'inserted-first', outcome: 'passed' }],
    [{ name: 'invalid', outcome: undefined as never }],
  ]));
  const progress = ledger.progress('r');
  assert.equal(progress.batches, 0);
  assert.equal(progress.results, 0);
  assert.equal(progress.infrastructure, 0);
  assert.equal(ledger.hasBatch('r', 0), false);
  ledger.close();
  rmSync(directory, { recursive: true, force: true });
});

test('JUnit pass/fail/skipped nested and escaped', () => {
  const results = parseJUnit(
    '<testsuites><testsuite><testcase name="a&amp;b"/>' +
    '<testcase name="nested"><failure message="expected&amp;actual">stack</failure></testcase>' +
    '<testcase name="skip"><skipped/></testcase></testsuite></testsuites>',
  );
  assert.deepEqual(results.map((result) => result.outcome), ['passed', 'failed', 'skipped']);
  assert.equal(results[0]?.name, 'a&b');
  assert.equal(results[1]?.reason, 'expected&actual');
});

test('JUnit test identity includes file and nested describe names', () => {
  const xml = '<testsuites><testsuite name="outer"><testsuite name="inner">' +
    '<testcase name="same name"/></testsuite></testsuite></testsuites>';
  const a = parseJUnit(xml, 'a.test.js')[0];
  const b = parseJUnit(xml, 'b.test.js')[0];
  assert.equal(a?.name, 'a.test.js :: outer > inner :: same name');
  assert.equal(b?.name, 'b.test.js :: outer > inner :: same name');
  assert.notEqual(a?.name, b?.name);
});

test('malformed JUnit rejected', () => {
  assert.throws(() => parseJUnit('nonsense'));
});

test('failure messages are retained with a bounded length and phases migrate safely', () => {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-phases-'));
  const ledger = new Ledger(join(directory, 'x.db'));
  ledger.createRun('r', '.', 'commit', false, 1, 1);
  ledger.recordBatch('r', 0, [[{
    name: 'flaky', outcome: 'failed', reason: 'x'.repeat(3000),
  }]]);
  assert.equal(ledger.failures('r', 'flaky')[0]?.length, 2000);
  ledger.setPhase('r', {
    testName: 'flaky', phase: 'inspect', state: 'rejected', attempts: 2,
    beforeCount: 3, afterCount: 1, verdict: 'cheating diff', flags: ['added sleep'],
    model: 'none', durationMs: 17,
  });
  assert.deepEqual(ledger.phases('r')[0], {
    testName: 'flaky', phase: 'inspect', state: 'rejected', attempts: 2,
    beforeCount: 3, afterCount: 1, verdict: 'cheating diff', flags: ['added sleep'],
    model: 'none', durationMs: 17,
  });
  ledger.close();
  rmSync(directory, { recursive: true, force: true });
});

test('legacy phase rows migrate to attempt keys and hunt outcomes', () => {
  const directory = mkdtempSync(join(tmpdir(), 'ledger-migration-'));
  const path = join(directory, 'x.db');
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE phases (
    run_id TEXT NOT NULL, test_name TEXT NOT NULL, phase TEXT NOT NULL,
    state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    before_count INTEGER NOT NULL DEFAULT 0, after_count INTEGER NOT NULL DEFAULT 0,
    verdict TEXT NOT NULL DEFAULT '', flags TEXT NOT NULL DEFAULT '[]',
    model TEXT NOT NULL DEFAULT 'none', duration_ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(run_id,test_name,phase)
  );
  INSERT INTO phases VALUES(
    'r','flaky','fix','needs_you',3,2,0,'three attempts exhausted','[]','none',9
  );`);
  old.close();
  const ledger = new Ledger(path);
  try {
    assert.equal(ledger.phase('r', 'flaky', 'fix', 3)?.state, 'failed');
    assert.equal(ledger.outcome('r', 'flaky'), 'needs_you');
    ledger.setPhase('r', {
      testName: 'flaky', phase: 'fix', state: 'running', attempts: 4,
      beforeCount: 0, afterCount: 0, verdict: '', flags: [], model: 'none', durationMs: 0,
    });
    assert.equal(ledger.phase('r', 'flaky', 'fix', 4)?.state, 'running');
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

