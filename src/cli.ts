#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { Ledger } from './ledger.js';
import { DockerExecutor, FakeExecutor } from './executor.js';
import { runBatches } from './runner.js';
import { runHunt } from './hunt.js';
import { log } from './log.js';
import { writeReport } from './report.js';

function argument(args: string[], key: string, fallback = ''): string {
  const index = args.indexOf(key);
  return index < 0 ? fallback : args[index + 1] ?? fallback;
}

function strictOption(args: string[], key: string): string {
  const indexes = args.flatMap((value, index) => value === key ? [index] : []);
  if (indexes.length > 1) throw new Error(`${key} may be given only once`);
  const index = indexes[0];
  if (index === undefined) return '';
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${key} requires a value`);
  return value;
}

function repeatedArguments(args: string[], key: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === key && args[index + 1]) values.push(args[index + 1]!);
  }
  return values;
}

function validateTestFiles(target: string, files: string[]): void {
  for (const file of files) {
    const resolved = resolve(target, file);
    const inside = relative(target, resolved);
    if (!file || isAbsolute(file) || inside === '..' || inside.startsWith(`..${sep}`) ||
      isAbsolute(inside)) {
      throw new Error(`--test-file must be a relative path inside the target: ${file}`);
    }
  }
}

function validateRunId(id: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id)) {
    throw new Error('--run-id must match ^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$');
  }
}

function positiveNumber(value: string, label: string): number {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw new Error(`${label} must be a positive number`);
  }
  return number;
}

function positiveInteger(value: string, label: string): number {
  const number = positiveNumber(value, label);
  if (!Number.isSafeInteger(number)) {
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
      const minHoursValue = argument(args, '--min-hours');
      const minHours = minHoursValue ? positiveNumber(minHoursValue, '--min-hours') : 0;
      const proveRuns = positiveInteger(argument(args, '--prove-runs', '300'), '--prove-runs');
      const image = argument(args, '--image', 'node:22-alpine');
      const iterationTimeout = positiveNumber(
        argument(args, '--iteration-timeout', '120'), '--iteration-timeout',
      );
      const cpus = positiveNumber(argument(args, '--cpus', '1'), '--cpus');
      const nodeArgs = repeatedArguments(args, '--node-arg');
      const testFiles = repeatedArguments(args, '--test-file');
      const publish = strictOption(args, '--publish');
      const sonarProject = strictOption(args, '--sonar-project');
      if (Boolean(publish) !== Boolean(sonarProject)) {
        throw new Error('--publish and --sonar-project must be given together');
      }
      const [owner, repository, ...extra] = publish.split('/');
      const validOwner = (part: string | undefined) =>
        Boolean(part && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(part));
      const validRepository = (part: string | undefined) =>
        Boolean(part && /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,98}[A-Za-z0-9])?$/.test(part));
      if (publish && (!validOwner(owner) || !validRepository(repository) ||
        extra.length > 0)) {
        throw new Error('--publish must be owner/repo');
      }
      if (sonarProject && !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,399}$/.test(sonarProject)) {
        throw new Error('--sonar-project has an invalid key');
      }
      validateTestFiles(target, testFiles);
      if (ledger.getRun(id)) throw new Error(`Run ${id} already exists; use resume`);
      await log(id, 'hunt start');
      await runHunt({
        id, target, batches, batchSize, maxFlakes, proveRuns, image, nodeArgs, testFiles,
        iterationTimeout, cpus, ledger, publish, sonarProject,
        executor: makeExecutor({ image, nodeArgs, testFiles, iterationTimeout, cpus }),
        ...(minHours ? { minHours } : {}),
      });
    } else if (command === 'run') {
      const targetArgument = argument(args, '--target');
      if (!targetArgument) throw new Error('--target is required');
      const target = resolve(targetArgument);
      if (!existsSync(target)) throw new Error(`Target does not exist: ${target}`);
      const batches = positiveInteger(argument(args, '--batches', '1'), '--batches');
      const batchSize = positiveInteger(argument(args, '--batch-size', '25'), '--batch-size');
      if (ledger.getRun(id)) throw new Error(`Run ${id} already exists; use resume`);
      const image = argument(args, '--image', 'node:22-alpine');
      const iterationTimeout = positiveNumber(
        argument(args, '--iteration-timeout', '120'), '--iteration-timeout',
      );
      const cpus = positiveNumber(argument(args, '--cpus', '1'), '--cpus');
      const nodeArgs = repeatedArguments(args, '--node-arg');
      const testFiles = repeatedArguments(args, '--test-file');
      validateTestFiles(target, testFiles);
      const executor = makeExecutor({ image, nodeArgs, testFiles, iterationTimeout, cpus });
      await log(id, 'start');
      await runBatches({
        id, target, batches, batchSize, ledger, executor, image, nodeArgs, testFiles,
        iterationTimeout, cpus,
      });
    } else if (command === 'resume') {
      const run = ledger.getRun(id);
      if (!run) throw new Error(`Unknown run: ${id}`);
      const executor = makeExecutor({
        image: run.image, nodeArgs: run.nodeArgs, testFiles: run.testFiles,
        iterationTimeout: run.iterationTimeout, cpus: run.cpus,
      });
      if (run.kind === 'hunt') {
        await runHunt({
          id, target: run.target, batches: run.batches, batchSize: run.batchSize,
          maxFlakes: run.maxFlakes,
          proveRuns: run.proveRuns, image: run.image,
          nodeArgs: run.nodeArgs, testFiles: run.testFiles,
          iterationTimeout: run.iterationTimeout, cpus: run.cpus,
          ledger, executor, resume: true, publish: run.publish,
          sonarProject: run.sonarProject,
          ...(argument(args, '--min-hours') ? {
            minHours: positiveNumber(argument(args, '--min-hours'), '--min-hours'),
          } : {}),
        });
      } else {
        await runBatches({
          id, target: run.target, batches: run.batches, batchSize: run.batchSize,
          ledger, executor, resume: true,
        });
      }
    } else if (command === 'report') {
      const path = await writeReport(ledger, id);
      console.log(path);
    } else if (command === 'status') {
      const status = {
        run: ledger.getRun(id),
        progress: ledger.progress(id),
        flaky: ledger.flaky(id),
        phases: ledger.phases(id),
        outcomes: Object.fromEntries(ledger.savedFlakes(id).map((flake) => [
          flake.name, ledger.outcome(id, flake.name) === 'fixed_in_test_code'
            ? 'fixed in test code, check that no bug is hidden'
            : ledger.outcome(id, flake.name),
        ])),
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

function makeExecutor(config: {
  image: string;
  nodeArgs: string[];
  testFiles: string[];
  iterationTimeout: number;
  cpus: number;
}) {
  if (process.env.COINFLIP_FAKE === '1') {
    return new FakeExecutor(
      [],
      process.env.COINFLIP_EXECUTIONS,
      Number(process.env.COINFLIP_FAKE_DELAY ?? 0),
    );
  }
  return new DockerExecutor(
    config.image, config.iterationTimeout * 1000, config.nodeArgs, config.testFiles, config.cpus,
  );
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message.split('\n')[0]);
  process.exitCode = 1;
});
