import { test } from 'node:test';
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
  const flaky = ledger.flaky('r');
  assert.equal(flaky.length, 1);
  assert.equal(flaky[0]?.name, 'x');
  assert.equal(flaky[0]?.failed, 1);
  assert.equal(flaky[0]?.total, 2);
  assert.equal(ledger.progress('r').batches, 1);
  ledger.close();
  rmSync(directory, { recursive: true, force: true });
});

test('JUnit pass/fail/skipped nested and escaped', () => {
  const results = parseJUnit(
    '<testsuites><testsuite><testcase name="a&amp;b"/>' +
    '<testcase name="nested"><failure/></testcase>' +
    '<testcase name="skip"><skipped/></testcase></testsuite></testsuites>',
  );
  assert.deepEqual(results.map((result) => result.outcome), ['passed', 'failed', 'skipped']);
  assert.equal(results[0]?.name, 'a&b');
});

test('malformed JUnit rejected', () => {
  assert.throws(() => parseJUnit('nonsense'));
});
