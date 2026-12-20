import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger, type PhaseState, type PhaseRecord } from './ledger.js';
import { reproduceTest, type ReproduceResult } from './reproduce.js';
import type { Executor } from './executor.js';

export async function withLedger(
  id: string,
  batches: number,
  size: number,
  options: Record<string, unknown>,
  body: (args: { ledger: Ledger; directory: string }) => Promise<void>
) {
  const directory = await mkdtemp(join(tmpdir(), `coinflip-${id}-`));
  const ledger = new Ledger(join(directory, 'ledger.sqlite'));
  try {
    ledger.createRun(id, '.', 'commit', false, batches, size, options);
    await body({ ledger, directory });
  } finally {
    ledger.close();
    await rm(directory, { recursive: true, force: true });
  }
}

export async function withReportLedger(
  body: (args: { ledger: Ledger; directory: string }) => Promise<void>
) {
  const original = process.cwd();
  await withLedger('report', 1, 2, { kind: 'hunt' }, async ({ ledger, directory }) => {
    process.chdir(directory);
    try {
      await body({ ledger, directory });
    } finally {
      process.chdir(original);
    }
  });
}

export function setReproduced(
  ledger: Ledger,
  id: string,
  testName: string,
  verdict: Record<string, unknown>,
  more: Partial<PhaseRecord> = {}
) {
  ledger.setPhase(id, {
    testName,
    phase: 'reproduce',
    state: 'completed',
    attempts: 1,
    beforeCount: 1,
    afterCount: 0,
    verdict: JSON.stringify(verdict),
    flags: [],
    model: 'none',
    durationMs: 0,
    ...more,
  });
}

export function setProof(
  ledger: Ledger,
  id: string,
  testName: string,
  state: PhaseState,
  afterCount: number,
  verdict: Record<string, unknown>
) {
  ledger.setPhase(id, {
    testName,
    phase: 'prove',
    state,
    attempts: 1,
    beforeCount: 0,
    afterCount,
    verdict: JSON.stringify(verdict),
    flags: [],
    model: 'none',
    durationMs: 0,
  });
}

export async function reproduceWith(
  executor: Executor,
  id: string,
  testName: string,
  testFile: string,
  ledger: Ledger,
  target: string,
  batchSize: number = 3
): Promise<ReproduceResult> {
  return await reproduceTest({
    id,
    testName,
    testFile,
    target,
    batchSize,
    ledger,
    executor,
    writeLog: async () => undefined,
  });
}
