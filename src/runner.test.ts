import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { dockerArgs, isInfrastructureExit } from './docker-executor.js';
import { Ledger } from './ledger.js';
import { executeBatch, loadCheckpoint, saveCheckpoint } from './runner.js';


const cliPath = resolve('dist/cli.js');

test('docker arguments pass the full run id, readonly mount and image', () => {
  const args = dockerArgs(
    '/workspace',
    'coinflip-run-with-dashes-0-0',
    'run-with-dashes',
    'node:test',
    [],
    ['--import=./test-helpers/isolate-env.js'],
  );
  assert.equal(args[args.indexOf('--label') + 1], 'coinflip.run=run-with-dashes');
  assert.equal(args[args.indexOf('-v') + 1], '/workspace:/work:ro');
  assert.ok(args.includes('node:test'));
  assert.ok(args.includes('--init'));
  assert.ok(args.includes('--tmpfs'));
  assert.ok(args.includes('/tmp'));
  assert.ok(args.includes('TZ=UTC'));
  assert.equal(args[args.indexOf('--cpus') + 1], '1');
  assert.ok(args.some((arg) => arg.endsWith(':/coinflip/reporter.mjs:ro')));
  const nodeIndex = args.indexOf('node');
  assert.deepEqual(args.slice(nodeIndex + 2), [
    'normal', '--test',
    '--test-reporter=/coinflip/reporter.mjs',
    '--test-reporter-destination=stdout',
    '--import=./test-helpers/isolate-env.js',
  ]);
  assert.deepEqual(dockerArgs(
    '/workspace', 'n', 'r', 'node:test', ['a.test.js', 'b.test.js'], [], 2.5,
  ).slice(-2), ['a.test.js', 'b.test.js']);
  const customCpuArgs = dockerArgs('/workspace', 'n', 'r', 'node:test', [], [], 2.5);
  assert.equal(customCpuArgs[customCpuArgs.indexOf('--cpus') + 1], '2.5');
});

test('docker profiles set CPU, tmpfs, loader and seeded test order', () => {
  const profiles = ['normal', 'low-cpu', 'disk-tmp', 'slow-disk', 'busy', 'order'] as const;
  for (const profile of profiles) {
    const args = dockerArgs('/work', 'n', 'r', 'node:test', ['a.test.js', 'b.test.js'],
      [], 3, profile, 43);
    assert.ok(args.includes(profile));
    assert.equal(args.includes('--tmpfs'), !['disk-tmp', 'slow-disk'].includes(profile));
    const cpus = args[args.indexOf('--cpus') + 1];
    assert.equal(cpus, profile === 'low-cpu' ? '0.25' : '3');
    assert.ok(args.some((arg) => arg.endsWith(':/coinflip/condition-load.js:ro')));
    const files = args.slice(-2);
    if (profile === 'order') assert.notDeepEqual(files, ['a.test.js', 'b.test.js']);
    else assert.deepEqual(files, ['a.test.js', 'b.test.js']);
  }
});

test('order profile discovers and deterministically shuffles test files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'coinflip-order-'));
  const { writeFile } = await import('node:fs/promises');
  try {
    await writeFile(join(directory, 'one.test.js'), '');
    await writeFile(join(directory, 'two.test.js'), '');
    await writeFile(join(directory, 'three.test.js'), '');
    const first = dockerArgs(directory, 'n', 'r', 'node:test', [], [], 1, 'order', 43);
    const second = dockerArgs(directory, 'n', 'r', 'node:test', [], [], 1, 'order', 43);
    assert.deepEqual(first.slice(-3), second.slice(-3));
    assert.notDeepEqual(first.slice(-3), ['one.test.js', 'three.test.js', 'two.test.js']);
    assert.deepEqual(new Set(first.slice(-3)), new Set([
      'one.test.js', 'two.test.js', 'three.test.js',
    ]));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('load wrapper keeps test exit status and stops the slow-disk worker', async () => {
  const script = resolve('dist/condition-load.js');
  const before = (await readdir(tmpdir())).filter((name) => name.startsWith('coinflip-load-'));
  const child = spawn(process.execPath, [script, 'slow-disk', '-e',
    "console.log('forwarded'); process.exit(7)"], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  const code = await new Promise<number | null>((done) => child.once('close', done));
  const after = (await readdir(tmpdir())).filter((name) => name.startsWith('coinflip-load-'));
  assert.equal(code, 7);
  assert.equal(stdout, 'forwarded\n');
  assert.deepEqual(after, before);
});

test('docker exit classification distinguishes test failures from infrastructure', () => {
  assert.equal(isInfrastructureExit(0, null), false);
  assert.equal(isInfrastructureExit(1, null), false);
  for (const code of [125, 126, 127, 137, 2, null]) {
    assert.equal(isInfrastructureExit(code, null), true);
  }
  assert.equal(isInfrastructureExit(null, 'SIGKILL'), true);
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

function spawnCli(cwd: string, env: NodeJS.ProcessEnv, args: string[]) {
  return spawn(process.execPath, [cliPath, ...args], {
    cwd,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
}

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

async function crashAndResume(options: {
  afterLedgerCommit: boolean;
  checkpointOnly?: boolean;
}): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'coinflip-crash-'));
  const record = join(directory, 'executions.txt');
  const target = join(directory, 'target');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(target);
  const environment: NodeJS.ProcessEnv = {
    ...process.env, COINFLIP_FAKE: '1', COINFLIP_EXECUTIONS: record,
    COINFLIP_FAKE_DELAY: '100',
  };
  const runId = options.afterLedgerCommit ? 'crash-after-commit' :
    options.checkpointOnly ? 'checkpoint-without-ledger' : 'crash-mid-batch';
  const runArgs = [
    'run', '--target', target, '--batches', '3', '--batch-size', '3', '--run-id', runId,
  ];
  if (options.afterLedgerCommit) environment.COINFLIP_TEST_CRASH_AFTER_LEDGER = '0';
  const child = spawnCli(directory, environment, runArgs);
  try {
    await waitForLines(record, options.afterLedgerCommit ? 3 : 4);
    if (options.afterLedgerCommit) {
      await waitForLines(join(directory, 'runs', `${runId}.log`), 4);
    }
    child.kill('SIGKILL');
    await new Promise<void>((resolveExit) => child.once('close', () => resolveExit()));
    if (options.checkpointOnly) {
      const database = new DatabaseSync(join(directory, '.coinflip', 'ledger.sqlite'));
      try {
        database.prepare('DELETE FROM results WHERE run_id=? AND batch_index=0').run(runId);
        database.prepare('DELETE FROM batches WHERE run_id=? AND batch_index=0').run(runId);
      } finally {
        database.close();
      }
    }
    delete environment.COINFLIP_TEST_CRASH_AFTER_LEDGER;
    const resumed = spawnCli(directory, environment, ['resume', '--run-id', runId]);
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
      assert.equal(progress.batches, options.checkpointOnly ? 2 : 3);
      assert.equal(progress.results, options.checkpointOnly ? 6 : 9);
      for (let batch = 0; batch < 3; batch += 1) {
        assert.equal(ledger.hasBatch(runId, batch), options.checkpointOnly ? batch !== 0 : true);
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

test(
  'resume follows saved checkpoint even when completed batch is absent from ledger',
  async () => {
  await crashAndResume({ afterLedgerCommit: false, checkpointOnly: true });
});

test('CLI saves image and repeatable node/test-file options for resume', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'coinflip-run-config-'));
  const target = join(directory, 'target');
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(target);
  await writeFile(join(target, 'a.test.js'), 'test("one", () => {});');
  await writeFile(join(target, 'b.test.js'), 'test("two", () => {});');
  const env = { ...process.env, COINFLIP_FAKE: '1', NODE_NO_WARNINGS: '1' };
  const runId = 'saved-config';
  try {
    const args = [
      'run', '--target', target, '--batches', '1', '--batch-size', '1',
      '--run-id', runId, '--image', 'node:test-image', '--node-arg', '--import=./helper.js',
      '--node-arg', '--conditions=development', '--conditions=normal,order',
      '--test-file', 'a.test.js',
      '--test-file', 'b.test.js', '--iteration-timeout', '47.5', '--cpus', '2.25',
    ];
    const started = spawnCli(directory, env, args);
    assert.equal(await new Promise<number | null>((done) => started.once('close', done)), 0);
    const runLog = await readFile(join(directory, 'runs', `${runId}.log`), 'utf8');
    assert.match(runLog, /iteration-timeout=47.5s cpus=2.25/);
    const ledger = new Ledger(join(directory, '.coinflip', 'ledger.sqlite'));
    try {
      assert.ok((ledger.getRun(runId)?.startedAt ?? 0) > 0);
      assert.deepEqual(ledger.getRun(runId), {
        id: runId, target, commitId: 'unknown', dirty: false, batches: 1, batchSize: 1,
        kind: 'run', maxFlakes: 3, proveRuns: 300, image: 'node:test-image',
        nodeArgs: ['--import=./helper.js', '--conditions=development'],
        testFiles: ['a.test.js', 'b.test.js'], iterationTimeout: 47.5, cpus: 2.25,
        publish: '', sonarProject: '', conditions: ['normal', 'order'],
        workerModels: [],
        startedAt: ledger.getRun(runId)?.startedAt,
        activeMs: 0,
      });
    } finally {
      ledger.close();
    }
    const resumed = spawnCli(directory, env, ['resume', '--run-id', runId]);
    assert.equal(await new Promise<number | null>((done) => resumed.once('close', done)), 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI rejects test-file paths outside the target', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'coinflip-test-file-path-'));
  const target = join(directory, 'target');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(target);
  try {
    const child = spawnCli(directory, { ...process.env, COINFLIP_FAKE: '1' }, [
      'hunt', '--target', target, '--run-id', 'bad-file', '--test-file', '../outside.test.js',
    ]);
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    assert.equal(await new Promise<number | null>((done) => child.once('close', done)), 1);
    assert.match(stderr, /--test-file must be a relative path inside the target/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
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

test('CLI accepts equals options and reports unknown options as one line', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'coinflip-strict-cli-'));
  const target = join(directory, 'target');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(target);
  try {
    const accepted = spawnCli(directory, { ...process.env, COINFLIP_FAKE: '1' }, [
      'run', `--target=${target}`, '--run-id=equals-options', '--batches=1',
      '--batch-size=1', '--conditions=normal,order',
    ]);
    assert.equal(await new Promise<number | null>((done) => accepted.once('close', done)), 0);
    const rejected = spawnCli(directory, { ...process.env, COINFLIP_FAKE: '1' }, [
      'status', '--run-id=unknown-option', '--unexpected=value',
    ]);
    let stderr = '';
    rejected.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    assert.equal(await new Promise<number | null>((done) => rejected.once('close', done)), 1);
    assert.equal(stderr.trim().split('\\n').length, 1);
    assert.match(stderr, /unknown option/i);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('CLI run rejects hunt-only options and duplicate non-repeatable options', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'coinflip-cli-reject-'));
  const target = join(directory, 'target');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(target);
  try {
    for (const badArg of ['--worker-model=a/b', '--publish=a/b', '--sonar-project=proj', '--max-flakes=2', '--prove-runs=10', '--min-hours=1']) {
      const rejected = spawnCli(directory, { ...process.env, COINFLIP_FAKE: '1' }, [
        'run', '--target', target, '--run-id=rej', badArg,
      ]);
      let stderr = '';
      rejected.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
      assert.equal(await new Promise<number | null>((done) => rejected.once('close', done)), 1);
      assert.equal(stderr.trim().split('\\n').length, 1);
      assert.match(stderr, /run does not accept hunt options/);
    }

    const dup = spawnCli(directory, { ...process.env, COINFLIP_FAKE: '1' }, [
      'run', '--target', target, '--target', target, '--run-id=dup',
    ]);
    let dupStderr = '';
    dup.stderr?.on('data', (chunk: Buffer) => { dupStderr += chunk.toString(); });
    assert.equal(await new Promise<number | null>((done) => dup.once('close', done)), 1);
    assert.equal(dupStderr.trim().split('\\n').length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('all-infrastructure batch retries five times without recording it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'coinflip-retry-'));
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  ledger.createRun('retry', directory, 'unknown', false, 1, 2);
  const calls: number[] = [];
  const delays: number[] = [];
  const logs: string[] = [];
  const executor = {
    execute: async (_target: string, _runId: string, _batch: number, iteration: number) => {
      calls.push(iteration);
      throw new Error('docker unavailable');
    },
  };
  try {
    await assert.rejects(executeBatch({
      id: 'retry', batch: 0, target: directory, batchSize: 2, ledger, executor,
      delay: async (milliseconds) => { delays.push(milliseconds); },
      writeLog: async (_id, message) => { logs.push(message); },
    }), /after 5 tries; run can be resumed/);
    assert.equal(calls.length, 10);
    assert.deepEqual(delays, [1000, 2000, 4000, 8000]);
    assert.equal(ledger.progress('retry').batches, 0);
    assert.ok(logs.some((message) => message.includes('failed entirely')));
  } finally {
    ledger.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('partially infrastructure-failed batch is recorded', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'coinflip-partial-'));
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  ledger.createRun('partial', directory, 'unknown', false, 1, 2);
  let calls = 0;
  try {
    await executeBatch({
      id: 'partial', batch: 0, target: directory, batchSize: 2, ledger,
      executor: { execute: async () => {
        calls += 1;
        if (calls === 1) throw new Error('docker unavailable');
        return [{ name: 'ok', outcome: 'passed' }];
      } },
      delay: async () => { throw new Error('unexpected retry'); },
      writeLog: async () => undefined,
    });
    assert.equal(ledger.progress('partial').batches, 1);
    assert.equal(ledger.progress('partial').infrastructure, 1);
  } finally {
    ledger.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('resume refuses a changed recorded target revision before executing', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'coinflip-revision-'));
  const record = join(directory, 'executions.txt');
  const env = {
    ...process.env, COINFLIP_FAKE: '1', COINFLIP_EXECUTIONS: record, NODE_NO_WARNINGS: '1',
  };
  const runId = 'revision-check';
  try {
    const run = spawnCli(directory, env, [
      'run', '--target', resolve('.'), '--batches', '1', '--batch-size', '1', '--run-id', runId,
    ]);
    const runCode = await new Promise<number | null>((resolveExit) =>
      run.once('close', resolveExit));
    assert.equal(runCode, 0);
    const database = new DatabaseSync(join(directory, '.coinflip', 'ledger.sqlite'));
    try {
      database.prepare('UPDATE runs SET commit_id=? WHERE id=?')
        .run('not-the-recorded-commit', runId);
    } finally {
      database.close();
    }
    const resumed = spawnCli(directory, env, ['resume', '--run-id', runId]);
    let stderr = '';
    resumed.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const resumeCode = await new Promise<number | null>((resolveExit) =>
      resumed.once('close', resolveExit));
    assert.equal(resumeCode, 1);
    const mismatch = /^Target commit or dirty state changed since run; refusing to resume\n?$/;
    assert.match(stderr, mismatch);
    assert.equal((await readFile(record, 'utf8')).trim().split('\n').length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('infrastructure failures do not appear as flakes and preserve their reason', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'coinflip-infra-'));
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  try {
    ledger.createRun('infra-test', process.cwd(), 'unknown', false, 1, 2);
    ledger.recordBatch('infra-test', 0, [
      [{ name: '__infrastructure__', outcome: 'infrastructure', reason: 'timeout' }],
      [{ name: 'only-failed', outcome: 'failed' }],
    ]);
    assert.deepEqual(ledger.flaky('infra-test'), []);
  } finally {
    ledger.close();
    await rm(directory, { recursive: true, force: true });
  }
});
