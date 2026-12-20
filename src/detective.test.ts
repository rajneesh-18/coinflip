import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diagnose, detectiveModels } from './detective.js';
import { resetModelTimeouts } from './model-client.js';

const input = {
  testIdentity: 'a.test.js :: flaky', failureCount: 2, totalRuns: 10,
  failureMessages: ['expected 1, got 2'], testSource: 'assert.equal(value, 1);', modules: [],
};
const valid = JSON.stringify({
  cause: 'race', evidence: ['shared state'], suggestedFix: 'isolate state', category: 'race',
  file: 'src/subject.ts',
});

function withKey(callback: () => Promise<void>): Promise<void> {
  resetModelTimeouts();
  const original = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'secret-key-value';
  return callback().finally(() => {
    resetModelTimeouts();
    if (original === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = original;
  });
}

test('Detective accepts a valid JSON answer and records model', async () => {
  await withKey(async () => {
    let receivedPrompt = '';
    const result = await diagnose(input, async (model, prompt) => {
      receivedPrompt = prompt;
      assert.equal(model, detectiveModels[0]);
      return valid;
    });
    assert.equal(result.model, detectiveModels[0]);
    assert.equal(result.diagnosis.cause, 'race');
    assert.equal(result.diagnosis.file, 'src/subject.ts');
    assert.match(receivedPrompt, /\"modules\":\[\]/);
  });
});

test('Detective retries invalid JSON once', async () => {
  await withKey(async () => {
    let calls = 0;
    const result = await diagnose(input, async () => {
      calls += 1;
      return calls === 1 ? 'not json' : valid;
    });
    assert.equal(calls, 2);
    assert.equal(result.diagnosis.category, 'race');
  });
});

test('Detective enforces a hard timeout and falls through to the next model', async () => {
  await withKey(async () => {
    const used: string[] = [];
    const result = await diagnose(input, async (model) => {
      used.push(model);
      if (used.length === 1) return new Promise<string>(() => undefined);
      return valid;
    }, async () => undefined, 5);
    assert.deepEqual(used, detectiveModels.slice(0, 2));
    assert.equal(result.model, detectiveModels[1]);
  });
});

test('Detective retries 429 once and logs redacted skipped-model reasons', async () => {
  await withKey(async () => {
    let calls = 0;
    const skipped: string[] = [];
    const result = await diagnose(input, async (_model, _prompt, key) => {
      calls += 1;
      if (calls === 1) throw new Error(`HTTP 429 secret ${key}`);
      return valid;
    }, async () => undefined, 1000, (_model, reason) => { skipped.push(reason); });
    assert.equal(result.modelUsed, true);
    assert.equal(calls, 2);
    assert.ok(skipped.some((reason) => reason.includes('retryable response')));
    assert.doesNotMatch(skipped.join(' '), /secret-key-value/);
  });
});

test('Detective falls back to evidence-only diagnosis when all models fail', async () => {
  await withKey(async () => {
    let calls = 0;
    const result = await diagnose(input, async (_model, _prompt, key) => {
      assert.equal(key, 'secret-key-value');
      calls += 1;
      throw new Error(`failed with key ${key}`);
    });
    assert.equal(calls, 3);
    assert.equal(result.model, 'none');
    assert.equal(result.modelUsed, false);
    assert.deepEqual(result.diagnosis.evidence, input.failureMessages);
    assert.doesNotMatch(JSON.stringify(result), /secret-key-value/);
  });
});
