import test from 'node:test';
import assert from 'node:assert/strict';

let sharedBalance = 0;

async function updateBalance(change) {
  let startingDelay = 10;
  if (change < 0) startingDelay = Math.random() < 0.5 ? 0 : 5;
  await new Promise((resolve) => setTimeout(resolve, startingDelay));
  const current = sharedBalance;
  await new Promise((resolve) => setTimeout(resolve, Math.random() < 0.5 ? 0 : 5));
  sharedBalance = current + change;
}

async function debit() {
  await updateBalance(-1);
}

async function credit() {
  await updateBalance(1);
}

test('timing: deadline races the completion timer', async () => {
  const timeout = Math.random() < 0.35 ? 1 : 5;
  const result = await Promise.race([
    new Promise((resolve) => setTimeout(() => resolve('done'), 2)),
    new Promise((resolve) => setTimeout(() => resolve('late'), timeout)),
  ]);
  assert.equal(result, 'done');
});

test('shared state: concurrent deposit and withdrawal preserve balance', async () => {
  sharedBalance = 10;
  await Promise.all([debit(), credit()]);
  assert.equal(sharedBalance, 10);
});

test('order: concurrent jobs finish in submission order', async () => {
  const completed = [];
  await Promise.all([
    new Promise((resolve) => setTimeout(() => {
      completed.push('first');
      resolve();
    }, Math.random() < 0.4 ? 0 : 3)),
    new Promise((resolve) => setTimeout(() => {
      completed.push('second');
      resolve();
    }, Math.random() < 0.4 ? 0 : 3)),
  ]);
  assert.deepEqual(completed, ['first', 'second']);
});

test('clock: a short async operation should preserve its timestamp millisecond', async () => {
  const start = Date.now();
  const end = await new Promise((resolve) => {
    if (Math.random() < 0.5) {
      queueMicrotask(() => resolve(Date.now()));
    } else {
      setTimeout(() => resolve(Date.now()), 0);
    }
  });
  assert.equal(start, end);
});

test('stable arithmetic', () => assert.equal(2 + 2, 4));
test('stable string behavior', () => assert.equal('coinflip'.toUpperCase(), 'COINFLIP'));
test('stable array behavior', () => assert.deepEqual([1, 2].map((value) => value * 2), [2, 4]));
