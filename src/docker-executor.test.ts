import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverTestFiles } from './docker-executor.js';

test('discoverTestFiles returns files in stable order and skips node_modules', async () => {
  const target = await mkdtemp(join(tmpdir(), 'coinflip-test-files-'));
  try {
    await mkdir(join(target, 'z-dir'), { recursive: true });
    await mkdir(join(target, 'node_modules', 'hidden'), { recursive: true });
    await writeFile(join(target, 'z-dir', 'b.test.js'), '');
    await writeFile(join(target, 'a.test.js'), '');
    await writeFile(join(target, 'node_modules', 'hidden', 'ignored.test.js'), '');

    assert.deepEqual(await discoverTestFiles(target), ['a.test.js', 'z-dir/b.test.js']);
  } finally {
    await rm(target, { recursive: true, force: true });
  }
});
