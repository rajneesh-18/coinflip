import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapePattern } from './phase-common.js';

test('worker test-name patterns escape regex metacharacters', () => {
  assert.equal(escapePattern('case (one)+.test'), 'case \\(one\\)\\+\\.test');
});
