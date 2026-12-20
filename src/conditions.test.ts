import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from './ledger.js';
import { profileForBatch, seedFor } from './conditions.js';
import { proveFix } from './prove.js';

function ledgerFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'conditions-'));
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  return { directory, ledger };
}

test('profiles rotate, persist across resume, and count outcomes by condition', () => {
  const { directory, ledger } = ledgerFixture();
  try {
    ledger.createRun('profiles', '.', 'commit', false, 3, 1, {
      conditions: ['normal', 'slow-disk'],
    });
    const profiles = ['normal', 'slow-disk', 'normal'] as const;
    profiles.forEach((profile, batch) => {
      const seed = seedFor('profiles', batch);
      assert.equal(profileForBatch(['normal', 'slow-disk'], batch), profile);
      const saved = ledger.setBatchCondition('profiles', batch, profile, seed);
      assert.equal(saved.profile, profile);
      assert.equal(saved.seed, seed);
      const resumed = ledger.setBatchCondition('profiles', batch, 'busy', 1);
      assert.equal(resumed.profile, profile);
      assert.equal(resumed.seed, seed);
      const outcome = profile === 'slow-disk' ? 'failed' : 'passed';
      ledger.recordBatch('profiles', batch, [[{ name: 'conditional', outcome }]]);
    });
    const counts = ledger.conditionCounts('profiles').map((row) => ({ ...row }));
    assert.deepEqual(counts, [
      { name: 'conditional', profile: 'normal', failed: 0, total: 2 },
      { name: 'conditional', profile: 'slow-disk', failed: 1, total: 1 },
    ]);
    const depends = ledger.conditionDependent('profiles').map((row) => ({ ...row }));
    assert.deepEqual(depends, [{ name: 'conditional', failed: 1, total: 3 }]);
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('worker usage tokens are summed from result-json turn details', () => {
  const { directory, ledger } = ledgerFixture();
  try {
    ledger.createRun('usage', '.', 'commit', false, 1, 1);
    ledger.setPhase('usage', {
      testName: 'x', phase: 'fix', state: 'completed', attempts: 1,
      beforeCount: 0, afterCount: 0, verdict: '', flags: [], model: 'none', durationMs: 1,
      tokenUsage: JSON.stringify({ turn: { input_tokens: 11, output_tokens: 7 } }),
      modelRequests: 3,
    });
    const stats = ledger.reportStats('usage');
    assert.equal(stats.inputTokens, 11);
    assert.equal(stats.outputTokens, 7);
    assert.equal(stats.modelCalls, 3);
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('proof uses the highest failure-rate condition for two thirds of runs', async () => {
  const { directory, ledger } = ledgerFixture();
  const used: string[] = [];
  try {
    ledger.createRun('proof-condition', directory, 'commit', false, 2, 1);
    ledger.setBatchCondition('proof-condition', 0, 'normal', 10);
    ledger.recordBatch('proof-condition', 0, [[
      { name: 'a.test.js :: target', outcome: 'passed' },
      { name: 'a.test.js :: target', outcome: 'failed' },
    ]]);
    ledger.setPhase('proof-condition', {
      testName: 'a.test.js :: target', phase: 'reproduce', state: 'completed', attempts: 1,
      beforeCount: 1, afterCount: 1, verdict: JSON.stringify({ succeeded: true, scope: 'run', condition: 'slow-disk', failures: 2, runs: 2 }),
      flags: [], model: 'none', durationMs: 0,
    });
    ledger.setBatchCondition('proof-condition', 1, 'slow-disk', 11);
    ledger.recordBatch('proof-condition', 1, [[
      { name: 'a.test.js :: target', outcome: 'failed' },
    ]]);
    await proveFix({
      id: 'proof-condition', testName: 'a.test.js :: target', testFile: 'a.test.js',
      target: directory, proveRuns: 3, batchSize: 1, ledger,
      originalFlakes: new Set(['a.test.js :: target']),
      executor: { execute: async (_target, _id, _batch, _iteration, _file, profile) => {
        used.push(profile ?? 'normal');
        return [{ name: 'a.test.js :: target', outcome: 'passed' }];
      } },
      writeLog: async () => undefined,
    });
    assert.deepEqual(used, ['slow-disk', 'slow-disk', 'normal']);
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
