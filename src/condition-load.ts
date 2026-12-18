import { spawn, type ChildProcess } from 'node:child_process';
import {
  openSync, writeSync, fsyncSync, closeSync, unlinkSync, ftruncateSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setImmediate } from 'node:timers/promises';

const mode = process.argv[2];

export const cpuState = new Float64Array(1);

if (mode === '--load-disk') {
  const path = join('/tmp', `coinflip-load-${process.pid}`);
  const descriptor = openSync(path, 'w');
  const buffer = Buffer.alloc(64 * 1024, 97);
  const maxSize = 4 * 1024 * 1024;
  let position = 0;
  let active = true;
  const stop = () => { active = false; };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  try {
    while (active) {
      if (position + buffer.length > maxSize) {
        ftruncateSync(descriptor, 0);
        position = 0;
      }
      position += writeSync(descriptor, buffer, 0, buffer.length, position);
      fsyncSync(descriptor);
      await setImmediate();
    }
  } finally {
    closeSync(descriptor);
    try { unlinkSync(path); } catch { /* The container may already be stopping. */ }
  }
} else if (mode === '--load-cpu') {
  while (true) {
    cpuState[0] = (cpuState[0] + Math.sqrt(Math.random())) % 1e9;
  }
} else {
  const profile = mode;
  const testArgs = process.argv.slice(3);
  const workers: ChildProcess[] = [];
  if (profile === 'slow-disk') {
    workers.push(spawn(process.execPath,
      [fileURLToPath(import.meta.url), '--load-disk'], { stdio: 'ignore' }));
  }
  if (profile === 'busy') {
    for (let count = 0; count < 2; count += 1) {
      workers.push(spawn(process.execPath,
        [fileURLToPath(import.meta.url), '--load-cpu'], { stdio: 'ignore' }));
    }
  }
  const stopWorkers = async (): Promise<void> => {
    for (const worker of workers) {
      if (worker.exitCode === null && worker.signalCode === null) {
        worker.kill('SIGTERM');
      }
    }
    await Promise.all(workers.map((worker) => new Promise<void>((done) => {
      if (worker.exitCode !== null || worker.signalCode !== null) {
        done();
        return;
      }
      worker.once('close', () => done());
      setTimeout(() => {
        if (worker.exitCode === null && worker.signalCode === null) {
          worker.kill('SIGKILL');
        }
        done();
      }, 1000).unref();
    })));
  };
  const child = spawn(process.execPath, testArgs, { stdio: 'inherit' });
  const result: { code: number | null; signal: NodeJS.Signals | null; error?: Error } =
    await new Promise((done) => {
      child.once('error', (error) => done({ code: 1, signal: null, error }));
      child.once('close', (code, signal) => done({ code, signal }));
    });
  await stopWorkers();
  if (result.error) {
    console.error(result.error.message);
    process.exitCode = 1;
  } else if (result.signal) {
    process.kill(process.pid, result.signal);
  } else {
    process.exitCode = result.code ?? 1;
  }
}
