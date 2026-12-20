#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { parseConditions } from './conditions.js';
import { Ledger } from './ledger.js';
import { DockerExecutor, FakeExecutor } from './executor.js';
import { runBatches } from './runner.js';
import { runHunt } from './hunt.js';
import { log } from './log.js';
import { writeReport } from './report.js';

const optionDefinitions = {
  'run-id': { type: 'string' }, target: { type: 'string' },
  batches: { type: 'string' }, 'batch-size': { type: 'string' },
  'max-flakes': { type: 'string' }, 'min-hours': { type: 'string' },
  'prove-runs': { type: 'string' }, image: { type: 'string' },
  'iteration-timeout': { type: 'string' }, cpus: { type: 'string' },
  'node-arg': { type: 'string', multiple: true }, 'test-file': { type: 'string', multiple: true },
  'worker-model': { type: 'string', multiple: true },
  publish: { type: 'string' }, 'sonar-project': { type: 'string' }, conditions: { type: 'string' },
} as const;

function cliValues(args: string[]) {
  const normalized: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if ((args[index] === '--node-arg' || args[index] === '--worker-model') && args[index + 1]) {
      normalized.push(`${args[index]}=${args[index + 1]}`);
      index += 1;
    } else normalized.push(args[index]!);
  }
  const counts = new Map<string, number>();
  for (const arg of normalized) {
    const name = arg.startsWith('--') ? arg.split('=')[0]!.slice(2) : arg;
    const def = optionDefinitions[name as keyof typeof optionDefinitions];
    if (def && !('multiple' in def && def.multiple)) {
      counts.set(name, (counts.get(name) ?? 0) + 1);
      if ((counts.get(name) ?? 0) > 1) {
        throw new Error(`Option --${name} can only be specified once`);
      }
    }
  }
  return parseArgs({ args: normalized, options: optionDefinitions, strict: true,
    allowPositionals: false }).values;
}

function get(values: ReturnType<typeof cliValues>, key: string, fallback = ''): string {
  const value = values[key as keyof typeof values];
  return typeof value === 'string' ? value : fallback;
}

function repeated(values: ReturnType<typeof cliValues>, key: string): string[] {
  const value = values[key as keyof typeof values];
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') return [value];
  return [];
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
  const command = process.argv[2];
  const args = process.argv.slice(3);
  const values = cliValues(args);
  const id = get(values, 'run-id');
  if (!id) throw new Error('--run-id is required');
  validateRunId(id);
  const ledger = new Ledger(resolve('.coinflip/ledger.sqlite'));
  try {
    if (command === 'hunt') {
      const targetArgument = get(values, 'target');
      if (!targetArgument) throw new Error('--target is required');
      const target = resolve(targetArgument);
      if (!existsSync(target)) throw new Error(`Target does not exist: ${target}`);
      const batches = positiveInteger(get(values, 'batches', '1'), '--batches');
      const batchSize = positiveInteger(get(values, 'batch-size', '25'), '--batch-size');
      const maxFlakes = positiveInteger(get(values, 'max-flakes', '3'), '--max-flakes');
      const minHoursValue = get(values, 'min-hours');
      const minHours = minHoursValue ? positiveNumber(minHoursValue, '--min-hours') : 0;
      const proveRuns = positiveInteger(get(values, 'prove-runs', '300'), '--prove-runs');
      const image = get(values, 'image', 'node:22-alpine');
      const iterationTimeout = positiveNumber(
        get(values, 'iteration-timeout', '120'), '--iteration-timeout',
      );
      const cpus = positiveNumber(get(values, 'cpus', '1'), '--cpus');
      const conditions = parseConditions(get(values, 'conditions', 'normal'));
      const nodeArgs = repeated(values, 'node-arg');
      const testFiles = repeated(values, 'test-file');
      const workerModels = repeated(values, 'worker-model');
      for (const model of workerModels) {
        const slash = model.indexOf('/');
        if (slash <= 0) {
          throw new Error(`--worker-model must be provider/model: ${model}`);
        }
        const provider = model.slice(0, slash);
        const baseModel = model.slice(slash + 1);
        if (!/^[A-Za-z0-9._-]+$/.test(provider) || !/^[A-Za-z0-9._-]+$/.test(baseModel)) {
          throw new Error(`--worker-model has invalid provider or model: ${model}`);
        }
      }
      const publish = get(values, 'publish');
      const sonarProject = get(values, 'sonar-project');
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
        workerModels, iterationTimeout, cpus, conditions, ledger, publish, sonarProject,
        executor: makeExecutor({ image, nodeArgs, testFiles, iterationTimeout, cpus }),
        ...(minHours ? { minHours } : {}),
      });
    } else if (command === 'run') {
      const targetArgument = get(values, 'target');
      if (!targetArgument) throw new Error('--target is required');
      const target = resolve(targetArgument);
      if (!existsSync(target)) throw new Error(`Target does not exist: ${target}`);
      if (repeated(values, 'worker-model').length > 0 ||
          get(values, 'publish') ||
          get(values, 'sonar-project') ||
          get(values, 'max-flakes') ||
          get(values, 'prove-runs') ||
          get(values, 'min-hours')) {
        throw new Error('run does not accept hunt options');
      }
      const batches = positiveInteger(get(values, 'batches', '1'), '--batches');
      const batchSize = positiveInteger(get(values, 'batch-size', '25'), '--batch-size');
      if (ledger.getRun(id)) throw new Error(`Run ${id} already exists; use resume`);
      const image = get(values, 'image', 'node:22-alpine');
      const iterationTimeout = positiveNumber(
        get(values, 'iteration-timeout', '120'), '--iteration-timeout',
      );
      const cpus = positiveNumber(get(values, 'cpus', '1'), '--cpus');
      const conditions = parseConditions(get(values, 'conditions', 'normal'));
      const nodeArgs = repeated(values, 'node-arg');
      const testFiles = repeated(values, 'test-file');
      validateTestFiles(target, testFiles);
      const executor = makeExecutor({ image, nodeArgs, testFiles, iterationTimeout, cpus });
      await log(id, 'start');
      await runBatches({
        id, target, batches, batchSize, ledger, executor, image, nodeArgs, testFiles,
        iterationTimeout, cpus, conditions,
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
          sonarProject: run.sonarProject, conditions: run.conditions,
          ...(get(values, 'min-hours') ? {
            minHours: positiveNumber(get(values, 'min-hours'), '--min-hours'),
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
        conditionCounts: ledger.conditionCounts(id),
        dependsOnConditions: ledger.conditionDependent(id),
        phases: ledger.phases(id),
        outcomes: Object.fromEntries(ledger.savedFlakes(id).map((flake) => [
          flake.name,
          ledger.monitoringBranchStats(id, flake.name, flake.name).failed > 0
            ? 'failed again while monitoring, needs human attention'
            : ledger.outcome(id, flake.name) === 'fixed_in_test_code'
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
