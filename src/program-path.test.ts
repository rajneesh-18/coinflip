import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findProgram } from './program-path.js';

test('findProgram resolves executables from its fixed system directories', () => {
  const path = findProgram('sh');
  assert.ok(path);
  assert.match(path, /^\/(?:usr\/bin|usr\/local\/bin|bin|opt\/homebrew\/bin)\/sh$/);
});

test('findProgram returns undefined for a missing executable', () => {
  assert.equal(findProgram('coinflip-program-that-does-not-exist'), undefined);
});

test('findProgram ignores a fake docker placed first in PATH', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'coinflip-fake-path-'));
  const fakeDocker = join(directory, 'docker');
  const originalPath = process.env.PATH;
  try {
    await writeFile(fakeDocker, '#!/bin/sh\nexit 99\n');
    await chmod(fakeDocker, 0o755);
    process.env.PATH = `${directory}${originalPath ? `:${originalPath}` : ''}`;
    assert.notEqual(findProgram('docker'), fakeDocker);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await rm(directory, { recursive: true, force: true });
  }
});
