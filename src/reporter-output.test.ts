import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseReporterOutput } from './reporter-output.js';

const prefix = 'COINFLIP_TEST_RESULT ';

function reporterResult(name: string, outcome = 'passed'): string {
  return `${prefix}${JSON.stringify({
    type: 'result', file: 'a.test.js', suite: '', name, outcome, duration: 1,
  })}`;
}

test('reporter output ignores unrelated stdout and keeps test identities', () => {
  const output = [
    'test printed this line',
    reporterResult('one'),
    `${prefix}${JSON.stringify({ type: 'summary', count: 1 })}`,
  ].join('\n');
  assert.deepEqual(parseReporterOutput(output), [
    { name: 'a.test.js :: one', outcome: 'passed' },
  ]);
});

test('reporter output requires a summary', () => {
  assert.throws(() => parseReporterOutput(reporterResult('one')), /missing reporter summary/);
});

test('reporter output rejects a mismatched result count', () => {
  const output = `${reporterResult('one')}\n${prefix}{"type":"summary","count":2}`;
  assert.throws(() => parseReporterOutput(output), /count mismatch/);
});

test('reporter output caps failure messages at 2000 characters', () => {
  const result = {
    type: 'result', file: 'a.test.js', suite: '', name: 'bad', outcome: 'failed',
    duration: 1, message: 'x'.repeat(3000),
  };
  const output = `${prefix}${JSON.stringify(result)}\n` +
    `${prefix}{"type":"summary","count":1}`;
  assert.equal(parseReporterOutput(output)[0]?.reason?.length, 2000);
});

test('Node reporter reports nested leaves, skips, load errors, and duplicate names', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'coinflip-reporter-'));
  const reporter = new URL('./reporter.js', import.meta.url);
  try {
    await writeFile(join(directory, 'a.test.js'), [
      'import { describe, it } from "node:test";',
      'describe("outer", () => describe("inner", () => {',
      'it("same", () => {});',
      'it.skip("skip", () => {});',
      'it.todo("todo");',
      'it("broken", () => { throw Error("failure"); });',
      '}));',
    ].join('\n'));
    await writeFile(join(directory, 'b.test.js'), [
      'import { test } from "node:test";',
      'test("same", () => {});',
    ].join('\n'));
    await writeFile(join(directory, 'c.test.js'), 'throw Error("load failure");');
    const environment = { ...process.env };
    delete environment.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, [
      '--test', `--test-reporter=${reporter.pathname}`,
      '--test-reporter-destination=stdout',
      join(directory, 'a.test.js'), join(directory, 'b.test.js'),
      join(directory, 'c.test.js'),
    ], { cwd: directory, encoding: 'utf8', env: environment });
    assert.ok(run.stdout.includes(`${prefix}{"type":"summary"`),
      `status=${run.status} stdout=${run.stdout} stderr=${run.stderr}`);
    const results = parseReporterOutput(run.stdout);
    assert.equal(run.status, 1);
    assert.equal(results.length, 6);
    assert.deepEqual(results.map((result) => result.name), [
      'a.test.js :: outer > inner :: same',
      'a.test.js :: outer > inner :: skip',
      'a.test.js :: outer > inner :: todo',
      'a.test.js :: outer > inner :: broken',
      'b.test.js :: same',
      'c.test.js :: (file)',
    ]);
    assert.deepEqual(results.map((result) => result.outcome), [
      'passed', 'skipped', 'skipped', 'failed', 'passed', 'failed',
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
