import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalSandbox } from '@future-agi/omega-core';
import { runFixer } from './fixer.js';

const script = `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const root = '__CONTROL__';
const args = process.argv.slice(2);
appendFileSync(join(root, 'args.jsonl'), JSON.stringify({ args, gemini: process.env.GEMINI_API_KEY,
  sonar: process.env.SONAR_TOKEN }) + '\\n');
const settings = JSON.parse(readFileSync(join(root, 'behavior.json'), 'utf8'));
const callPath = join(root, 'calls');
let count = 0;
try { count = Number(readFileSync(callPath, 'utf8')); } catch {}
count += 1;
writeFileSync(callPath, String(count));
if (settings.mode === 'delay') {
  setInterval(() => undefined, 1000);
  await new Promise(() => {});
}
if (settings.mode === 'retry' && count === 1) process.exit(75);
if (settings.mode === 'usage') {
  console.log(JSON.stringify({ error: 'usage limit reached' }));
  process.exit(1);
}
if (settings.mode === 'quota') {
  console.error('quota exhausted; resets in 27d 16h (2027-01-15 06:49)');
  process.exit(1);
}
if (settings.mode === 'stdout-quota') {
  console.log(JSON.stringify({ final_text: 'quota exhausted' }));
  process.exit(1);
}
if (settings.mode === 'rate-limit') {
  console.error('rate limit exceeded per minute');
  process.exit(1);
}
if (settings.mode === 'timeout-rate-limit') {
  console.log(JSON.stringify({
    token_usage: { turn: { input_tokens: 5 } },
    model_steps: 2,
  }));
  console.error("agent error: the run's time limit ended it while the provider was being retried (--timeout 50m 00s): rate limited; the provider's last refusal: You exceeded your current quota");
  process.exit(143);
}
if (settings.mode === 'resource-exhausted') {
  console.error('RESOURCE_EXHAUSTED error');
  process.exit(1);
}
if (settings.mode === 'permission') {
  console.log(JSON.stringify({ exit_classification: 'permission_fail' }));
  process.exit(1);
}
if (settings.mode === 'permission-count') {
  console.log(JSON.stringify({ permissions: { denied: 1 } }));
  process.exit(1);
}
if (settings.mode === 'nonzero') process.exit(1);
if (settings.mode === 'nonzero-changed') {
  writeFileSync(join(root, 'changed'), 'yes');
  process.exit(1);
}
if (settings.mode === 'success' || settings.mode === 'retry') {
  writeFileSync(join(root, 'changed'), 'yes');
  console.log(JSON.stringify({ final_text: 'worker summary',
    usage: { turn: { input_tokens: 11, output_tokens: 7 } }, model_steps: 3 }));
}
process.exit(0);
`;

interface Setup {
  directory: string;
  sandbox: LocalSandbox;
  program: string;
  runId: string;
  previousOmegaHome?: string;
}

async function setup(mode: string): Promise<Setup> {
  const directory = await mkdtemp(join(tmpdir(), 'coinflip-fixer-'));
  const worktree = join(directory, 'tree');
  await mkdir(worktree);
  const program = join(directory, 'fake-tirion');
  await writeFile(program, `#!${process.execPath}\n` +
    script.replaceAll('__CONTROL__', directory));
  await chmod(program, 0o755);
  await writeFile(join(directory, 'behavior.json'), JSON.stringify({ mode }));
  const previousOmegaHome = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = join(directory, 'omega');
  return {
    directory, sandbox: new LocalSandbox({ mode: 'local', root: worktree,
      confineShell: 'off', inheritEnv: false }), program, runId: `fix-${process.pid}`,
    previousOmegaHome,
  };
}

async function execute(value: Setup, timeoutSeconds = 3) {
  const worktree = join(value.directory, 'tree');
  return runFixer({
    runId: value.runId, worktree, briefPath: join(value.directory, 'brief.md'),
    timeoutSeconds, programPath: value.program,
    sessionStorePath: join(value.directory, 'sessions'),
    changed: async () => readFile(join(value.directory, 'changed'))
      .then(() => true).catch(() => false),
    sandbox: value.sandbox,
  });
}

async function cleanup(value: Setup): Promise<void> {
  await value.sandbox.dispose();
  if (value.previousOmegaHome === undefined) delete process.env.OMEGA_HOME;
  else process.env.OMEGA_HOME = value.previousOmegaHome;
  await rm(value.directory, { recursive: true, force: true });
}

test('fixer succeeds with exact arguments and a minimal worker environment', async () => {
  const value = await setup('success');
  const previousGemini = process.env.GEMINI_API_KEY;
  const previousSonar = process.env.SONAR_TOKEN;
  process.env.GEMINI_API_KEY = 'must-not-leak';
  process.env.SONAR_TOKEN = 'must-not-leak';
  try {
    const result = await execute(value);
    assert.equal(result.status, 'finished', result.output);
    assert.equal(result.changed, true);
    assert.equal(result.finalText, 'worker summary');
    assert.equal(result.tokenUsage, '{"turn":{"input_tokens":11,"output_tokens":7}}');
    assert.equal(result.modelRequests, 3);
    const captured = JSON.parse((await readFile(join(value.directory, 'args.jsonl'),
      'utf8')).trim()) as { args: string[]; gemini?: string; sonar?: string };
    assert.deepEqual(captured.args, [
      '--prompt', `@${join(value.directory, 'brief.md')}`, '--cd', join(value.directory, 'tree'),
      '--format', 'result-json', '--timeout', '3', '--max-model-requests', '40', '--access',
      'workspace', '--shell-sandbox', 'required', '--prompt-permission-mode', 'fail-on-ask',
    ]);
    assert.equal(captured.gemini, undefined);
    assert.equal(captured.sonar, undefined);
    await assert.rejects(readFile(join(process.cwd(), '.coinflip', 'work', value.runId,
      'worker.json')));
  } finally {
    if (previousGemini === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = previousGemini;
    if (previousSonar === undefined) delete process.env.SONAR_TOKEN;
    else process.env.SONAR_TOKEN = previousSonar;
    await cleanup(value);
  }
});

test('fixer recognizes empty diff, connection retry, timeout and usage limit', async () => {
  const empty = await setup('empty');
  try { assert.equal((await execute(empty)).status, 'failed'); }
  finally { await cleanup(empty); }
  const retry = await setup('retry');
  try {
    let result = await execute(retry);
    if (result.status === 'connection_lost') result = await execute(retry);
    assert.equal(result.status, 'finished', `${result.output}; calls=` +
      await readFile(join(retry.directory, 'calls'), 'utf8').catch(() => 'missing'));
    assert.equal(Number(await readFile(join(retry.directory, 'calls'), 'utf8')), 2);
  } finally { await cleanup(retry); }
  const timeout = await setup('delay');
  try {
    const result = await execute(timeout, 1);
    assert.equal(result.status, 'timed_out', JSON.stringify(result));
  } finally { await cleanup(timeout); }
  const usage = await setup('usage');
  try { assert.equal((await execute(usage)).status, 'usage_limit'); }
  finally { await cleanup(usage); }
  const quota = await setup('quota');
  try { assert.equal((await execute(quota)).status, 'usage_limit'); }
  finally { await cleanup(quota); }
  const stdoutQuota = await setup('stdout-quota');
  try {
    const result = await execute(stdoutQuota);
    assert.notEqual(result.status, 'usage_limit');
  } finally { await cleanup(stdoutQuota); }
  const rateLimit = await setup('rate-limit');
  try {
    const result = await execute(rateLimit);
    assert.equal(result.status, 'rate_limited');
  } finally { await cleanup(rateLimit); }
  const timeoutRateLimit = await setup('timeout-rate-limit');
  try {
    const result = await execute(timeoutRateLimit);
    assert.equal(result.status, 'rate_limited');
    assert.equal(result.tokenUsage, '{"turn":{"input_tokens":5}}');
    assert.equal(result.modelRequests, 2);
  } finally { await cleanup(timeoutRateLimit); }
  const resourceExhausted = await setup('resource-exhausted');
  try {
    const result = await execute(resourceExhausted);
    assert.equal(result.status, 'usage_limit');
  } finally { await cleanup(resourceExhausted); }
});

test('any exit 1 with changed work is marked worker stopped early', async () => {
  const value = await setup('nonzero-changed');
  try {
    const result = await execute(value);
    assert.equal(result.status, 'failed');
    assert.equal(result.changed, true);
    assert.match(result.output, /worker stopped early/);
  } finally {
    await cleanup(value);
  }
});

test('permission failure preserves changed work and ignores unchanged work', async () => {
  const changed = await setup('permission');
  try {
    await writeFile(join(changed.directory, 'changed'), 'yes');
    const result = await execute(changed);
    assert.equal(result.status, 'failed');
    assert.equal(result.changed, true);
    assert.match(result.output, /worker stopped early/);
  } finally { await cleanup(changed); }
  const unchanged = await setup('permission');
  try {
    const result = await execute(unchanged);
    assert.equal(result.status, 'permission_denied');
    assert.equal(result.changed, false);
    assert.doesNotMatch(result.output, /worker stopped early/);
  } finally { await cleanup(unchanged); }
  const permissionCount = await setup('permission-count');
  try {
    const result = await execute(permissionCount);
    assert.equal(result.status, 'permission_denied');
  } finally { await cleanup(permissionCount); }
});
