import test from 'node:test';
import assert from 'node:assert/strict';
import { runInOrder } from '../src/queue.js';

test('concurrent job results retain submission order', async () => {
  const results = await runInOrder([
    () => new Promise((resolve) => setTimeout(() => resolve('first'), Math.random() * 8)),
    () => new Promise((resolve) => setTimeout(() => resolve('second'), Math.random() * 8)),
  ]);
  assert.deepEqual(results, ['first', 'second']);
});
