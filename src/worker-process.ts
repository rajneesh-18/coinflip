import { execFileSync } from 'node:child_process';
import { open, readFile, rename, rm, mkdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

interface WorkerRecord {
  pid: number;
  startTime: string;
}

function parseLinuxStartTime(stat: string): string | undefined {
  const close = stat.lastIndexOf(')');
  if (close < 0) return undefined;
  return stat.slice(close + 2).split(/\s+/)[19];
}

export function processStartTime(pid: number): string | undefined {
  if (process.platform === 'linux') {
    try {
      return parseLinuxStartTime(readFileSync(`/proc/${pid}/stat`, 'utf8'));
    } catch {
      return undefined;
    }
  }
  try {
    const ps = process.platform === 'darwin' ? '/bin/ps' : '/usr/bin/ps';
    return execFileSync(ps, ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function writeWorkerRecord(path: string, record: WorkerRecord): Promise<void> {
  const absolute = resolve(path);
  await mkdir(dirname(absolute), { recursive: true });
  const temporary = `${absolute}.${process.pid}.tmp`;
  const file = await open(temporary, 'w');
  try {
    await file.writeFile(JSON.stringify(record));
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, absolute);
}

async function readWorkerRecord(path: string): Promise<WorkerRecord | undefined> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as Partial<WorkerRecord>;
    if (!Number.isSafeInteger(value.pid) || typeof value.startTime !== 'string') return undefined;
    return { pid: value.pid as number, startTime: value.startTime };
  } catch {
    return undefined;
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    try { process.kill(pid, signal); } catch { /* already gone */ }
  }
}

export async function stopRecordedWorker(path: string): Promise<void> {
  const record = await readWorkerRecord(path);
  if (!record) {
    await rm(path, { force: true });
    return;
  }
  if (processStartTime(record.pid) !== record.startTime) {
    await rm(path, { force: true });
    return;
  }
  signalGroup(record.pid, 'SIGTERM');
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (processStartTime(record.pid) !== record.startTime) break;
    await sleep(50);
  }
  if (processStartTime(record.pid) === record.startTime) {
    signalGroup(record.pid, 'SIGKILL');
  }
  await rm(path, { force: true });
}

export function workerRecordPath(runId: string): string {
  return resolve('.coinflip', 'work', runId, 'worker.json');
}
