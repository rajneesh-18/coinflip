import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { dockerArgs } from './docker-executor.js';
import { isInfrastructureExit, parseJUnit } from './junit.js';
import { Ledger } from './ledger.js';
import { loadCheckpoint, saveCheckpoint } from './runner.js';


const cliPath = resolve('dist/cli.js');

test('docker arguments pass the full run id, readonly mount and image', () => {
  const args = dockerArgs(
    '/workspace',
    'coinflip-run-with-dashes-0-0',
    'run-with-dashes',
    'node:test',
  );
  assert.equal(args[args.indexOf('--label') + 1], 'coinflip.run=run-with-dashes');
  assert.equal(args[args.indexOf('-v') + 1], '/workspace:/work:ro');
  assert.ok(args.includes('node:test'));
});

test('docker exit classification distinguishes test failures from infrastructure', () => {
  assert.equal(isInfrastructureExit(0, null), false);
  assert.equal(isInfrastructureExit(1, null), false);
  for (const code of [125, 126, 127, 137, 2, null]) {
    assert.equal(isInfrastructureExit(code, null), true);
  }
  assert.equal(isInfrastructureExit(null, 'SIGKILL'), true);
});

test('JUnit requires parseable cases and returns actual test outcomes', () => {
  const xml = '<testsuite><testcase name="ok"/><testcase name="bad">' +
    '<failure/></testcase></testsuite>';
  assert.deepEqual(parseJUnit(xml).map(({ outcome }) => outcome), ['passed', 'failed']);
  assert.throws(() => parseJUnit('<testsuite></testsuite>'));
});

test('checkpoint save and load persist the full checkpoint', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'coinflip-checkpoint-'));
  const path = join(directory, 'state.json');
  const checkpoint = {
    id: 'checkpoint', phase: 'after_superstep' as const, superstep: 0,
    createdAt: new Date().toISOString(), completedNodeIds: ['batch-0'],
    scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: ['batch-1'], state: {},
  };
  try {
    await saveCheckpoint(path, checkpoint);
    assert.deepEqual(await loadCheckpoint(path), checkpoint);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function spawnCli(cwd: string, env: NodeJS.ProcessEnv) {
  return spawn(process.execPath, [cliPath, ...argumentsForCli], {
    cwd,
    env,
    stdio: 'ignore',
  });
}
let argumentsForCli: string[] = [];

async function waitForLines(path: string, count: number): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    try {
      const lines = (await readFile(path, 'utf8')).trim().split('\n').filter(Boolean);
      if (lines.length >= count) return;
    } catch { /* record file is created by the child */ }
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  throw new Error(`execution record did not reach ${count} lines`);
}

async function crashAndResume(options: { afterLedgerCommit: boolean }): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'coinflip-crash-'));
  const record = join(directory, 'executions.txt');
  const target = join(directory, 'target');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(target);
  const environment: NodeJS.ProcessEnv = {
    ...process.env, COINFLIP_FAKE: '1', COINFLIP_EXECUTIONS: record,
    COINFLIP_FAKE_DELAY: '100',
  };
  const runId = options.afterLedgerCommit ? 'crash-after-commit' : 'crash-mid-batch';
  argumentsForCli = [
    'run', '--target', target, '--batches', '3', '--batch-size', '3', '--run-id', runId,
  ];
  if (options.afterLedgerCommit) environment.COINFLIP_TEST_CRASH_AFTER_LEDGER = '0';
  const child = spawnCli(directory, environment);
  try {
    await waitForLines(record, options.afterLedgerCommit ? 3 : 4);
    if (options.afterLedgerCommit) {
      await waitForLines(join(directory, 'runs', `${runId}.log`), 3);
    }
    child.kill('SIGKILL');
    await new Promise<void>((resolveExit) => child.once('close', () => resolveExit()));
    delete environment.COINFLIP_TEST_CRASH_AFTER_LEDGER;
    argumentsForCli = ['resume', '--run-id', runId];
    const resumed = spawnCli(directory, environment);
    const code = await new Promise<number | null>((resolveExit) => {
      resumed.once('close', resolveExit);
    });
    assert.equal(code, 0);
    const lines = (await readFile(record, 'utf8')).trim().split('\n').filter(Boolean);
    const counts = new Map<string, number>();
    for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
    if (options.afterLedgerCommit) {
      for (let batch = 0; batch < 3; batch += 1) {
        for (let iteration = 0; iteration < 3; iteration += 1) {
          assert.equal(counts.get(`${batch},${iteration}`), 1);
        }
      }
    } else {
      for (let iteration = 0; iteration < 3; iteration += 1) {
        assert.equal(counts.get(`0,${iteration}`), 1);
        assert.equal(counts.get(`2,${iteration}`), 1);
      }
      assert.equal(counts.get('1,0'), 2);
      assert.equal(counts.get('1,1'), 1);
      assert.equal(counts.get('1,2'), 1);
    }
    const ledger = new Ledger(join(directory, '.coinflip', 'ledger.sqlite'));
    try {
      const progress = ledger.progress(runId);
      assert.equal(progress.batches, 3);
      assert.equal(progress.results, 9);
      for (let batch = 0; batch < 3; batch += 1) {
        assert.equal(ledger.hasBatch(runId, batch), true);
      }
    } finally {
      ledger.close();
    }
  } finally {
    child.kill('SIGKILL');
    await rm(directory, { recursive: true, force: true });
  }
}

test('SIGKILL mid batch recovers with exactly-once committed batches', async () => {
  await crashAndResume({ afterLedgerCommit: false });
});

test('SIGKILL after ledger commit before checkpoint recovers without rerunning', async () => {
  await crashAndResume({ afterLedgerCommit: true });
});

test('CLI rejects invalid run ids with a one-line failure', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'coinflip-cli-'));
  try {
    const child = spawn(process.execPath, [cliPath, 'status', '--run-id', '../bad'], {
      cwd: directory,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const code = await new Promise<number | null>((resolveExit) => {
      child.once('close', resolveExit);
    });
    assert.equal(code, 1);
    assert.match(stderr, /--run-id must match/);
    assert.doesNotMatch(stderr, /\nError:/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('infrastructure failures do not appear as flakes and preserve their reason', () => {
  const directory = resolve('.coinflip-test-ledger.sqlite');
  const ledger = new Ledger(directory);
  try {
    ledger.createRun('infra-test', process.cwd(), 'unknown', false, 1, 2);
    ledger.recordBatch('infra-test', 0, [
      [{ name: '__infrastructure__', outcome: 'infrastructure', reason: 'timeout' }],
      [{ name: 'only-failed', outcome: 'failed' }],
    ]);
    assert.deepEqual(ledger.flaky('infra-test'), []);
  } finally {
    ledger.close();
    void rm(directory, { force: true });
  }
});
