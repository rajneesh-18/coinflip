import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { log } from './log.js';

test('log entries stay on one line and cap each value', async () => {
  const id = `line-check-${process.pid}-${Date.now()}`;
  const path = join('runs', `${id}.log`);
  try {
    await log(id, `reason=${'x'.repeat(250)}\nsecond=${'y'.repeat(250)}`);
    const output = await readFile(path, 'utf8');
    assert.equal(output.trimEnd().split('\n').length, 1);
    assert.ok(output.includes(`reason=${'x'.repeat(193)}`));
    assert.ok(output.includes(`second=${'y'.repeat(193)}`));
  } finally {
    await rm(path, { force: true });
  }
});
