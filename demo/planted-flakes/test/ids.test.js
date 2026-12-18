import test from 'node:test';
import assert from 'node:assert/strict';
import { createId } from '../src/ids.js';

test('ids created together are unique', async () => {
  const first = createId();
  if (Math.random() < 0.5) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  const second = createId();
  assert.notEqual(first, second);
});
