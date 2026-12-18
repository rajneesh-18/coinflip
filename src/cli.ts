#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Ledger } from './ledger.js';
import { DockerExecutor, FakeExecutor } from './executor.js';
import { runBatches } from './runner.js';
import { runHunt } from './hunt.js';
import { log } from './log.js';

function argument(args: string[], key: string, fallback = ''): string {
  const index = args.indexOf(key);
  return index < 0 ? fallback : args[index + 1] ?? fallback;
}

function validateRunId(id: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id)) {
    throw new Error('--run-id must match ^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$');
  }
}

function positiveInteger(value: string, label: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return number;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args.shift();
  const id = argument(args, '--run-id');
  if (!id) throw new Error('--run-id is required');
  validateRunId(id);
  const ledger = new Ledger(resolve('.coinflip/ledger.sqlite'));
  try {
    if (command === 'hunt') {
      const targetArgument = argument(args, '--target');
      if (!targetArgument) throw new Error('--target is required');
      const target = resolve(targetArgument);
      if (!existsSync(target)) throw new Error(`Target does not exist: ${target}`);
      const batches = positiveInteger(argument(args, '--batches', '1'), '--batches');
      const batchSize = positiveInteger(argument(args, '--batch-size', '25'), '--batch-size');
      const maxFlakes = positiveInteger(argument(args, '--max-flakes', '3'), '--max-flakes');
      const proveRuns = positiveInteger(argument(args, '--prove-runs', '300'), '--prove-runs');
      if (ledger.getRun(id)) throw new Error(`Run ${id} already exists; use resume`);
      await log(id, 'hunt start');
      await runHunt({
        id, target, batches, batchSize, maxFlakes, proveRuns, ledger,
        executor: makeExecutor(args),
      });
    } else if (command === 'run') {
      const targetArgument = argument(args, '--target');
      if (!targetArgument) throw new Error('--target is required');
      const target = resolve(targetArgument);
      if (!existsSync(target)) throw new Error(`Target does not exist: ${target}`);
      const batches = positiveInteger(argument(args, '--batches', '1'), '--batches');
      const batchSize = positiveInteger(argument(args, '--batch-size', '25'), '--batch-size');
      if (ledger.getRun(id)) throw new Error(`Run ${id} already exists; use resume`);
      const executor = makeExecutor(args);
      await log(id, 'start');
      await runBatches({ id, target, batches, batchSize, ledger, executor });
    } else if (command === 'resume') {
      const run = ledger.getRun(id);
      if (!run) throw new Error(`Unknown run: ${id}`);
      const executor = makeExecutor(args);
      if (run.kind === 'hunt') {
        await runHunt({
          id, target: run.target, batches: run.batches, batchSize: run.batchSize,
          maxFlakes: run.maxFlakes,
          proveRuns: run.proveRuns,
          ledger, executor, resume: true,
        });
      } else {
        await runBatches({
          id, target: run.target, batches: run.batches, batchSize: run.batchSize,
          ledger, executor, resume: true,
        });
      }
    } else if (command === 'status') {
      const status = {
        run: ledger.getRun(id),
        progress: ledger.progress(id),
        flaky: ledger.flaky(id),
        phases: ledger.phases(id),
        infrastructureFailures: ledger.progress(id).infrastructure,
      };
      console.log(JSON.stringify(status, null, 2));
    } else {
      throw new Error('Usage: coinflip run|hunt|resume|status --run-id <id>');
    }
  } finally {
    ledger.close();
  }
}

function makeExecutor(args: string[]) {
  if (process.env.COINFLIP_FAKE === '1') {
    return new FakeExecutor(
      [],
      process.env.COINFLIP_EXECUTIONS,
      Number(process.env.COINFLIP_FAKE_DELAY ?? 0),
    );
  }
  return new DockerExecutor(argument(args, '--image', 'node:22-alpine'));
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message.split('\n')[0]);
  process.exitCode = 1;
});
