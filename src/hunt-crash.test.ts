import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { requireProgram } from './program-path.js';

const git = requireProgram('git');
const entry = resolve('dist/hunt-crash-entry.js');

async function until(path: string, predicate: (text: string) => boolean): Promise<string> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    try {
      const text = await readFile(path, 'utf8');
      if (predicate(text)) return text;
    } catch { /* child creates the independent record */ }
    await new Promise((done) => setTimeout(done, 10));
  }
  const last = await readFile(path, 'utf8').catch(() => 'no record file');
  throw new Error(`crash harness did not record the expected event: ${path}: ${last}`);
}

function launch(directory: string, id: string, phase: string, record: string, env: NodeJS.ProcessEnv = {}) {
  return spawn(process.execPath, [entry, id, phase, record], {
    cwd: directory, stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, ...env },
  });
}

async function exit(child: ReturnType<typeof launch>): Promise<void> {
  await new Promise<void>((done) => child.once('close', () => done()));
}

async function setupDirectory(phase: string): Promise<{ directory: string, target: string, record: string, id: string }> {
  const directory = await mkdtemp(join(tmpdir(), `coinflip-hunt-${phase}-`));
  const target = join(directory, 'package');
  const record = join(directory, 'independent-record.txt');
  const id = `crash-${phase}`;
  await mkdir(target);
  await writeFile(join(target, 'bug.test.js'), 'test("flake", () => {});\n');
  await writeFile(join(target, 'bug.js'), 'export const value = 0;\n');
  await writeFile(join(directory, '.gitignore'),
    '.coinflip/\nruns/\nresume.flag\nindependent-record.txt\n');
  execFileSync(git, ['init', '-q'], { cwd: directory });
  execFileSync(git, ['config', 'user.name', 'Crash test'], { cwd: directory });
  execFileSync(git, ['config', 'user.email', 'crash@example.invalid'], { cwd: directory });
  execFileSync(git, ['add', '.'], { cwd: directory });
  execFileSync(git, ['commit', '-qm', 'initial'], { cwd: directory });
  return { directory, target, record, id };
}

async function runCrash(phase: string): Promise<void> {
  const { directory, record, id } = await setupDirectory(phase);
  let child = launch(directory, id, phase, record);
  let workerPid: number | undefined;
  try {
    const trigger = phase === 'diagnose' ? 'diagnose-call' :
      phase === 'reproduce' ? 'control-waiting' :
      phase === 'fix' ? 'worker-' :
      phase === 'inspect' ? 'inspect-call' : phase === 'prove' ? 'proof-waiting' :
      phase === 'publish' ? 'pr-created' : '<!-- coinflip:';
    const text = await until(record, (contents) => contents.includes(trigger));
    if (phase === 'fix') {
      const match = text.match(/worker-(\d+)/);
      assert.ok(match);
      workerPid = Number(match[1]);
      await until(join(directory, '.coinflip', 'work', id, 'worker.json'), Boolean);
    }
    child.kill('SIGKILL');
    await exit(child);
    await writeFile(join(directory, 'resume.flag'), 'resume');
    child = launch(directory, id, phase, record);
    const code = await new Promise<number | null>((done) => child.once('close', done));
    assert.equal(code, 0, await readFile(record, 'utf8'));

    const events = (await readFile(record, 'utf8')).trim().split('\n');
    const phaseCounts = new Map<string, number>();
    for (const event of events) {
      if (!event.startsWith('phase-')) continue;
      const name = event.slice('phase-'.length);
      phaseCounts.set(name, (phaseCounts.get(name) ?? 0) + 1);
    }
    for (const name of ['diagnose', 'reproduce', 'fix', 'inspect', 'prove', 'publish', 'gate']) {
      const publishing = phase === 'publish' || phase === 'gate';
      const expected = !publishing && ['publish', 'gate'].includes(name) ? 0 :
        name === phase ? 2 : 1;
      assert.equal(phaseCounts.get(name) ?? 0, expected, `${phase}: ${name} phase count`);
    }
    
    if (phase === 'reproduce') {
      assert.equal(events.filter(e => e === 'control-0-0').length, 1, 'control-0-0');
      assert.equal(events.filter(e => e === 'control-0-1').length, 1, 'control-0-1');
      assert.equal(events.filter(e => e === 'control-1-0').length, 2, 'control-1-0');
      assert.equal(events.filter(e => e === 'control-1-1').length, 1, 'control-1-1');
    }

    const proofZero = events.filter((event) => event.startsWith('proof-0-')).length;
    assert.equal(proofZero, 2, 'first finished proof batch has exactly two iterations');
    const database = resolve(directory, '.coinflip', 'ledger.sqlite');
    const output = execFileSync(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(${JSON.stringify(database)});
      console.log(JSON.stringify({
        proofs: db.prepare('SELECT batch_index, COUNT(*) AS n FROM proof_results '
          + 'WHERE run_id=? GROUP BY batch_index').all(${JSON.stringify(id)}),
        reproduce: db.prepare('SELECT batch_index, COUNT(*) AS n FROM reproduce_results '
          + 'WHERE run_id=? GROUP BY batch_index').all(${JSON.stringify(id)}),
        phases: db.prepare('SELECT phase, state FROM phases WHERE run_id=?')
          .all(${JSON.stringify(id)})
      })); db.close();
    `], { encoding: 'utf8' });
    const state = JSON.parse(output) as {
      proofs: Array<{ batch_index: number; n: number }>;
      reproduce: Array<{ batch_index: number; n: number }>;
      phases: Array<{ phase: string; state: string }>;
    };
    if (phase === 'reproduce') {
      const batches = state.reproduce.map((item) => item.batch_index)
        .sort((left, right) => left - right);
      assert.deepEqual(batches, [0, 1]); // Two batches (0 and 1)
      assert.ok(state.reproduce.every(b => b.n === 2)); // 2 iterations per batch (batchSize=2)
    }
    const batches = state.proofs.map((item) => item.batch_index).sort((left, right) => left - right);
    assert.deepEqual(batches, [0, 500000]);
    assert.ok(state.phases.every((item) => item.state === 'completed'));
    const worktrees = execFileSync(git, ['-C', directory, 'worktree', 'list', '--porcelain'], {
      encoding: 'utf8',
    }).split('\n').filter((line) => line.startsWith('worktree ') && line.includes(id));
    assert.equal(worktrees.length, 1);
    const branches = execFileSync(git, ['-C', directory, 'branch', '--list',
      `coinflip/${id}/*`], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
    assert.equal(branches.length, 1);
    const messages = execFileSync(git, ['-C', directory, 'log', '--all', '--format=%s'], {
      encoding: 'utf8',
    }).split('\n');
    assert.equal(messages.filter((message) => message === 'Repair flaky test bug.test.js :: flaky')
      .length, 1);
    assert.equal((await readFile(join(directory, '.coinflip', 'work', id, 'worker.json'))
      .catch(() => '')).length, 0);
    if (workerPid) {
      let running = true;
      for (let attempt = 0; attempt < 100 && running; attempt += 1) {
        try { process.kill(workerPid, 0); } catch { running = false; }
        if (running) await new Promise((done) => setTimeout(done, 10));
      }
      assert.equal(running, false, 'orphaned fake worker must be gone');
    }
  } finally {
    child.kill('SIGKILL');
    await rm(directory, { recursive: true, force: true });
  }
}

async function closed(child: ReturnType<typeof launch>): Promise<{ code: number | null; signal: string | null }> {
  const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
  try {
    return await new Promise((done) =>
      child.once('close', (code, signal) => done({ code, signal })));
  } finally {
    clearTimeout(timer);
  }
}

async function runMonitoringCrash(): Promise<void> {
  const { directory, record, id } = await setupDirectory('monitoring');
  try {
    const first = await closed(launch(directory, id, 'monitoring', record,
      { COINFLIP_TEST_CRASH_AFTER_MONITORING: '0' }));
    assert.equal(first.signal, 'SIGKILL');
    await writeFile(join(directory, 'resume.flag'), 'resume');
    const second = await closed(launch(directory, id, 'monitoring', record));
    assert.equal(second.code, 0);
    const events = (await readFile(record, 'utf8')).trim().split('\n');
    assert.equal(events.filter((event) => event === 'detect-0-0').length, 3,
      'detection, original and repaired code: batch 0 was not run again');
    const db = new DatabaseSync(resolve(directory, '.coinflip', 'ledger.sqlite'));
    try {
      const batches = (db.prepare('SELECT DISTINCT batch_index AS batch FROM monitoring_results ORDER BY batch_index')
        .all() as Array<{ batch: number }>).map((row) => row.batch);
      assert.ok(batches.length >= 2, 'monitoring went on after the crash');
      assert.deepEqual(batches, batches.map((_batch, index) => index), 'no gap in the batches');
      const twice = db.prepare('SELECT COUNT(*) AS n FROM monitoring_results '
        + 'GROUP BY branch, batch_index, iteration, name HAVING COUNT(*) > 1').all();
      assert.equal(twice.length, 0, 'no result is stored twice');
    } finally {
      db.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('hunt crash recovery survives SIGKILL while monitoring', async () => {
    await runMonitoringCrash();
});

test('hunt crash recovery survives SIGKILL in every crew phase',
  { concurrency: true }, async () => {
  await Promise.all(['diagnose', 'reproduce', 'fix', 'inspect', 'prove', 'publish', 'gate'].map(runCrash));
});
