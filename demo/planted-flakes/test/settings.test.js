import test from 'node:test';
import assert from 'node:assert/strict';
import { getSettings, loadSettings } from '../src/settings.js';

test('settings load completes before callers read them', async () => {
  await loadSettings(() => new Promise((resolve) => {
    setTimeout(() => resolve({ theme: 'dark' }), Math.random() * 8);
  }));
  assert.equal(getSettings().theme, 'dark');
});
