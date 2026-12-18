import test from 'node:test';
import assert from 'node:assert/strict';
import { changeBalance, getBalance, setBalance } from '../src/account.js';

test('concurrent balance changes are both applied', async () => {
  setBalance(10);
  await Promise.all([changeBalance(-1), changeBalance(1)]);
  assert.equal(getBalance(), 10);
});
