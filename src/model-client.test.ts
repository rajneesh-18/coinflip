import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseModelJson, redactKey } from './model-client.js';

test('shared model client parses JSON fences and redacts API keys', () => {
  assert.deepEqual(parseModelJson('```json\n{"ok":true}\n```'), { ok: true });
  assert.equal(redactKey('request secret-key failed', 'secret-key'),
    'request [REDACTED] failed');
});
