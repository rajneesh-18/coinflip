import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { processStartTime, writeWorkerRecord } from './worker-process.js';

async function main(): Promise<void> {
  const [recordPath, command, ...args] = process.argv.slice(2);
  if (!recordPath || !command) throw new Error('worker wrapper requires record path and command');
  const child = spawn(command, args, {
    stdio: 'inherit', detached: process.platform !== 'win32', env: process.env,
  });
  if (!child.pid) throw new Error('worker process did not start');
  let stopping = false;
  const forward = (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    try {
      const target = process.platform === 'win32' ? child.pid! : -child.pid!;
      process.kill(target, signal);
    } catch { /* child already exited */ }
  };
  process.on('SIGTERM', () => forward('SIGTERM'));
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGHUP', () => forward('SIGHUP'));
  process.on('SIGQUIT', () => forward('SIGQUIT'));
  const completion = new Promise<number>((resolve) => {
    child.once('error', () => resolve(1));
    child.once('exit', (exitCode, signal) => resolve(exitCode ?? (signal ? 1 : 0)));
  });
  const startTime = processStartTime(child.pid);
  if (!startTime) {
    forward('SIGKILL');
    throw new Error('could not determine worker process start time');
  }
  await writeWorkerRecord(recordPath, { pid: child.pid, startTime });
  const code = await completion;
  await rm(recordPath, { force: true });
  process.exitCode = code;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
