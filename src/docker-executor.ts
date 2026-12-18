import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { requireDocker } from './program-path.js';
import type { Executor } from './executor.js';
import type { TestResult } from './ledger.js';
import { isInfrastructureExit, parseJUnit } from './junit.js';

export function dockerArgs(
  target: string,
  name: string,
  runId: string,
  image = 'node:22-alpine',
  testFile?: string,
  nodeArgs: string[] = [],
) {
  return [
    'run', '--rm', '--name', name, '--label', `coinflip.run=${runId}`,
    '--memory', '1g', '--cpus', '1', '--network', 'none',
    '-v', `${target}:/work:ro`, '-w', '/work', image, 'node', '--test',
    ...nodeArgs, '--test-reporter=junit', ...(testFile ? [testFile] : []),
  ];
}

function tail(value: string, length = 600): string {
  return value.slice(-length).trim();
}

export function selectTestFiles(
  discovered: string[], configured: string[], requested?: string,
): string[] {
  const allowed = configured.length === 0 ? discovered : discovered.filter((file) =>
    configured.some((item) => file === item || file.endsWith(`/${item}`)));
  return requested ? allowed.filter((file) => file === requested) : allowed;
}

export async function discoverTestFiles(target: string): Promise<string[]> {
  const files: string[] = [];
  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (/^(?:.*\.(?:test|spec)|.*[-_]test)\.(?:js|cjs|mjs|ts|cts|mts)$/.test(entry.name) ||
        /^test\.(?:js|cjs|mjs|ts|cts|mts)$/.test(entry.name) ||
        path.split(sep).includes('test') && /\.(?:js|cjs|mjs|ts|cts|mts)$/.test(entry.name)) {
        files.push(relative(target, path).split(sep).join('/'));
      }
    }
  }
  await visit(target);
  return files.sort((a, b) => a.localeCompare(b, 'en'));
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

export class DockerExecutor implements Executor {
  constructor(
    private readonly image = 'node:22-alpine',
    private readonly timeoutMs = 120_000,
    private readonly nodeArgs: string[] = [],
    private readonly testFiles: string[] = [],
  ) {}

  async execute(
    target: string,
    runId: string,
    batch: number,
    iteration: number,
    testFile?: string,
  ): Promise<TestResult[]> {
    const discovered = await discoverTestFiles(target);
    const files = selectTestFiles(discovered, this.testFiles, testFile);
    if (files.length === 0) throw new Error('infrastructure:no Node test files found');
    const results: TestResult[] = [];
    for (const [fileIndex, file] of files.entries()) {
      results.push(...await this.executeFile(target, runId, batch, iteration, file, fileIndex));
    }
    return results;
  }

  private async executeFile(
    target: string,
    runId: string,
    batch: number,
    iteration: number,
    file: string,
    fileIndex: number,
  ): Promise<TestResult[]> {
    const name = `coinflip-${runId}-${batch}-${iteration}-${fileIndex}`;
    let output = '';
    let stderr = '';
    let timedOut = false;
    let spawnError: Error | undefined;
    const exit = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) => {
      const args = dockerArgs(target, name, runId, this.image, `/work/${file}`, this.nodeArgs);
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
      const results = parseJUnit(output, file);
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
      const child = spawn(requireDocker(), ['ps', '-aq', '--filter', `label=coinflip.run=${runId}`], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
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

