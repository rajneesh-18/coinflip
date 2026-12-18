import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from './ledger.js';
import { proveFix } from './prove.js';

test('proof batches are recorded once and ignore previously flaky neighbors', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'coinflip-proof-'));
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  ledger.createRun('proof', directory, 'commit', false, 1, 2);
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
