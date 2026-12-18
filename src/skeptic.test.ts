import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspectDiff, reviewDiff } from './skeptic.js';

const header = 'diff --git a/tests/a.test.js b/tests/a.test.js\n' +
  '--- a/tests/a.test.js\n+++ b/tests/a.test.js\n@@ -1 +1 @@\n';

test('Skeptic rejects each deterministic cheating rule', async () => {
  const cases = [
    ['+test.skip("bad", () => {});', 'skipped'],
    ['-assert.equal(value, 1);', 'assertion'],
    ['+for (let attempt = 0; attempt < 3; attempt += 1) assert.ok(value);', 'loop'],
    ['+try {} catch (error) {}', 'swallows'],
    ['+++ /dev/null\n-assert.ok(value);', 'deleted'],
  ];
  for (const [change, reason] of cases) {
    const review = await reviewDiff(`${header}${change}`, 'tests');
    assert.equal(review.verdict, 'reject', change);
    assert.match(review.reason, new RegExp(reason, 'i'));
    assert.equal(review.model, 'none');
  }
});

test('Skeptic rejects paths/configuration and keeps allowed timing flags', () => {
  const outside = `${header}diff --git a/src/app.ts b/src/app.ts\n+++ b/src/app.ts\n`;
  assert.ok(inspectDiff(outside, 'tests').rejected.some((item) => item.includes('outside')));
  const config = 'diff --git a/package.json b/package.json\n+++ b/package.json\n';
  assert.ok(inspectDiff(config, '').rejected.some((item) => item.includes('dependencies')));
  const honest = `${header}+await new Promise((resolve) => setTimeout(resolve, 10));\n`;
  assert.deepEqual(inspectDiff(honest, 'tests').rejected, []);
  assert.deepEqual(inspectDiff(honest, 'tests').flags, ['added sleep']);
});

test('Skeptic catches nested package files and counts assertion drops', () => {
  const packageChange = 'diff --git a/demo/package.json b/demo/package.json\n' +
    '--- a/demo/package.json\n+++ b/demo/package.json\n';
  assert.ok(inspectDiff(packageChange, '').rejected.some((item) => item.includes('dependencies')));
  const deletedLine = `${header}-assert.equal(value, 1);\n`;
  assert.ok(inspectDiff(deletedLine, 'tests').rejected.some((item) => item.includes('assertion')));
  const moved = `${header}-  assert.equal(value, 1);\n+assert.equal(value, 1);\n`;
  assert.deepEqual(inspectDiff(moved, 'tests').rejected, []);
  const addedSkip = `${header}+test.todo('later');\n`;
  assert.ok(inspectDiff(addedSkip, 'tests').rejected.some((item) => item.includes('skipped')));
});

test('model rejection cannot override a deterministic rejection', async () => {
  let called = false;
  const result = await reviewDiff(`${header}-expect(value).toEqual(1);`, 'tests', async () => {
    called = true;
    return { verdict: 'accept', reason: 'looks good', model: 'model' };
  });
  assert.equal(result.verdict, 'reject');
  assert.equal(called, false);
});

test('honest diff goes through model review and records skipped when absent', async () => {
  const diff = `${header}+const value = 2;\n`;
  const skipped = await reviewDiff(diff, 'tests');
  assert.equal(skipped.reason, 'model review skipped');
  const reviewed = await reviewDiff(diff, 'tests', async () => ({
    verdict: 'reject', reason: 'concern', model: 'review-model',
  }));
  assert.equal(reviewed.verdict, 'reject');
  assert.equal(reviewed.model, 'review-model');
});
