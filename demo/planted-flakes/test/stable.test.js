import test from 'node:test';
import assert from 'node:assert/strict';

test('stable arithmetic', () => assert.equal(2 + 2, 4));
test('stable string behavior', () => assert.equal('coinflip'.toUpperCase(), 'COINFLIP'));
test('stable array behavior', () => assert.deepEqual([1, 2].map((value) => value * 2), [2, 4]));
