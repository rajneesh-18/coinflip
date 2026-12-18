import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  callModelsInOrder, parseModelJson, redactKey, resetModelTimeouts,
} from './model-client.js';

test('shared model client parses JSON fences and redacts API keys', () => {
  assert.deepEqual(parseModelJson('```json\n{"ok":true}\n```'), { ok: true });
  assert.equal(redactKey('request secret-key failed', 'secret-key'),
    'request [REDACTED] failed');
});

test('model timeout cools a model down for later calls', async () => {
  resetModelTimeouts();
  let calls = 0;
  const skipped: string[] = [];
  const options = {
    prompt: 'review', key: 'secret', agentName: 'test', instructions: 'test',
    models: ['cooldown-test'], timeoutMs: 1,
    call: async () => {
      calls += 1;
      return new Promise<string>(() => undefined);
    },
    validate: (value: unknown) => value,
    onSkip: (_model: string, reason: string) => { skipped.push(reason); },
  };
  await assert.rejects(callModelsInOrder(options), /model unavailable/);
  await assert.rejects(callModelsInOrder(options), /model unavailable/);
  assert.equal(calls, 1);
  assert.ok(skipped.some((reason) => reason.includes('timed out')));
  resetModelTimeouts();
});
