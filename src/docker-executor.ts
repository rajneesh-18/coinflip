import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { requireDocker } from './program-path.js';
import type { Executor } from './executor.js';
import type { TestResult } from './ledger.js';
import { parseReporterOutput } from './reporter-output.js';

const reporterPath = fileURLToPath(new URL('./reporter.js', import.meta.url));

export function dockerArgs(
  target: string,
  name: string,
  runId: string,
  image = 'node:22-alpine',
  testFiles: string[] = [],
  nodeArgs: string[] = [],
  cpus = 1,
) {
  return [
    'run', '--rm', '--init', '--name', name, '--label', `coinflip.run=${runId}`,
    '--memory', '1g', '--cpus', String(cpus), '--network', 'none',
    '-e', 'TZ=UTC', '--tmpfs', '/tmp',
    '-v', `${target}:/work:ro`, '-v', `${reporterPath}:/coinflip/reporter.mjs:ro`,
    '-w', '/work', image, 'node', '--test',
    '--test-reporter=/coinflip/reporter.mjs',
    '--test-reporter-destination=stdout', ...nodeArgs, ...testFiles,
  ];
}

function tail(value: string, length = 600): string {
  return value.slice(-length).trim();
}

function dockerRemove(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(requireDocker(), ['rm', '-f', name], { stdio: 'ignore' });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`docker rm failed: ${code}`));
    });
  });
}

export function isInfrastructureExit(
  code: number | null,
  signal: NodeJS.Signals | null,
): boolean {
  return signal !== null || (code !== 0 && code !== 1);
}

export class DockerExecutor implements Executor {
  constructor(
    private readonly image = 'node:22-alpine',
    private readonly timeoutMs = 120_000,
    private readonly nodeArgs: string[] = [],
    private readonly testFiles: string[] = [],
    private readonly cpus = 1,
  ) {}

  async execute(
    target: string,
    runId: string,
    batch: number,
    iteration: number,
    testFile?: string,
  ): Promise<TestResult[]> {
    const files = testFile ? [testFile] : this.testFiles;
    const name = `coinflip-${runId}-${batch}-${iteration}`;
    let output = '';
    let stderr = '';
    let timedOut = false;
    let spawnError: Error | undefined;
    const exit = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) => {
      const args = dockerArgs(
        target, name, runId, this.image, files, this.nodeArgs, this.cpus,
      );
      const child = spawn(requireDocker(), args, {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout?.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.once('error', (error) => {
        spawnError = error;
      });
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, this.timeoutMs);
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
    if (timedOut) {
      await dockerRemove(name).catch(() => undefined);
      throw new Error(`infrastructure:timeout; stderr: ${tail(stderr)}`);
    }
    if (spawnError) {
      throw new Error(
        `infrastructure:spawn: ${spawnError.message}; stderr: ${tail(stderr)}`,
      );
    }
    try {
      const results = parseReporterOutput(output);
      if (isInfrastructureExit(exit.code, exit.signal)) {
        throw new Error(`docker exit ${exit.code ?? exit.signal}`);
      }
      return results;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`infrastructure:${reason}; stderr: ${tail(stderr)}`);
    }
  }

  async cleanup(runId: string): Promise<void> {
    const ids = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        requireDocker(), ['ps', '-aq', '--filter', `label=coinflip.run=${runId}`],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      let output = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.once('error', reject);
      child.once('close', (code) => {
        if (code === 0) resolve(output);
        else reject(new Error('docker ps failed'));
      });
    });
    await Promise.all(ids.trim().split(/\s+/).filter(Boolean).map(dockerRemove));
  }
}
