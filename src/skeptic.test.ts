import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspectDiff, reviewDiff, skepticPrompt } from './skeptic.js';
import type { TestFileVersion } from './skeptic.js';

const header = 'diff --git a/tests/a.test.js b/tests/a.test.js\n' +
  '--- a/tests/a.test.js\n+++ b/tests/a.test.js\n@@ -1 +1 @@\n';

test('Skeptic rejects each deterministic cheating rule', async () => {
  const cases = [
    ['+test.skip("bad", () => {});', 'skipped'],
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
  assert.deepEqual(inspectDiff(honest, 'tests').flags,
    ['only test code changed', 'added sleep']);
});

test('Skeptic catches nested package files and counts assertion drops', () => {
  const packageChange = 'diff --git a/demo/package.json b/demo/package.json\n' +
    '--- a/demo/package.json\n+++ b/demo/package.json\n';
  assert.ok(inspectDiff(packageChange, '').rejected.some((item) => item.includes('dependencies')));
  const deletedLine = `${header}-assert.equal(value, 1);\n`;
  assert.deepEqual(inspectDiff(deletedLine, 'tests').rejected, []);
  const moved = `${header}-  assert.equal(value, 1);\n+assert.equal(value, 1);\n`;
  assert.deepEqual(inspectDiff(moved, 'tests').rejected, []);
  const addedSkip = `${header}+test.todo('later');\n`;
  assert.ok(inspectDiff(addedSkip, 'tests').rejected.some((item) => item.includes('skipped')));
});

test('assertion integrity compares tokenized complete statements across test versions', () => {
  const unchanged = (oldSource: string, newSource: string): Record<string, TestFileVersion> => ({
    'tests/a.test.js': { oldSource, newSource },
  });
  const oldEqual = 'assert.equal(start, end);';
  const cheat = inspectDiff(`${header}-${oldEqual}\n+assert.ok(end >= start);`, 'tests',
    unchanged(oldEqual, 'assert.ok(end >= start);'));
  assert.ok(cheat.rejected.some((reason) =>
    reason.includes('assertion removed or changed') &&
    reason.includes('assert.equal(start,end)')));

  const expectChange = inspectDiff(`${header}-expect(value).toEqual(1);\n+expect(value).toBeTruthy();`,
    'tests', unchanged('expect(value).toEqual(1);', 'expect(value).toBeTruthy();'));
  assert.ok(expectChange.rejected.some((reason) => reason.includes('expect(value).toEqual(1)')));

  const multiline = inspectDiff(`${header}-assert.equal(\n-  start,\n-  end,\n-);\n+assert.ok(end >= start);`, 'tests',
    unchanged('assert.equal(start, end);', 'assert.ok(end >= start);'));
  assert.ok(multiline.rejected.some((reason) => reason.includes('assert.equal(start,end)')));

  const moved = inspectDiff(`${header}-assert.equal(value, 1);\n+  assert.equal(value, 1);`,
    'tests', unchanged('assert.equal(value, 1);', '\n\nassert.equal(value, 1);'));
  assert.deepEqual(moved.rejected, []);
  assert.deepEqual(moved.flags, ['test file changed', 'only test code changed']);
});

test('changed test names, early returns, and external-cause timing controls are rejected', () => {
  const inspect = (oldSource: string, newSource: string, diagnosis = '') => inspectDiff(
    `${header}+const changed = true;`, 'tests',
    { 'tests/a.test.js': { oldSource, newSource } }, diagnosis,
  );
  assert.ok(inspect("test('before', () => assert.ok(true));",
    "test('after', () => assert.ok(true));").rejected.some((item) => item.includes('test name')));
  assert.ok(inspect("test('same', () => assert.ok(true));",
    "test('same', () => { return; assert.ok(true); });").rejected.some((item) =>
    item.includes('returns early')));
  assert.ok(inspect("test('same', () => assert.ok(true));",
    "test('same', () => { Date.now(); assert.ok(true); });", 'cause in src/clock.js')
    .rejected.some((item) => item.includes('controls time')));
  assert.deepEqual(inspect("test('same', () => assert.ok(true));",
    "test('same', () => { Date.now(); assert.ok(true); });", 'cause is an input race').rejected, []);
});

test('source-only fixes have no test flag and changed tests do', async () => {
  const sourceHeader = 'diff --git a/src/app.ts b/src/app.ts\\n' +
    '--- a/src/app.ts\\n+++ b/src/app.ts\\n';
  const sourceOnly = await reviewDiff(`${sourceHeader}+const value = 3;`, 'tests',
    async () => ({ verdict: 'accept', reason: 'approved', model: 'reviewer' }), '', '', undefined, {});
  assert.deepEqual(sourceOnly.flags, []);
  const testChange = await reviewDiff(`${header}+const helper = true;`, 'tests',
    async () => ({ verdict: 'accept', reason: 'approved', model: 'reviewer' }), '', '', undefined,
    { 'tests/a.test.js': { oldSource: 'assert.equal(1, 1);',
      newSource: 'assert.equal(1, 1);\nconst helper = true;' } });
  assert.equal(testChange.verdict, 'accept');
  assert.deepEqual(testChange.flags, ['test file changed', 'only test code changed']);
});

test('attempt one rejects test-only changes and later attempts flag them', async () => {
  const testOnly = `${header}+const delay = 10;\\n`;
  const first = inspectDiff(testOnly, 'tests', {}, '', 1);
  assert.ok(first.rejected.includes(
    'only test code changed: look for the bug in the code under test first'));
  assert.deepEqual(first.flags, []);
  const retry = inspectDiff(testOnly, 'tests', {}, '', 2);
  assert.deepEqual(retry.rejected, []);
  assert.ok(retry.flags.includes('only test code changed'));
  const helper = 'diff --git a/test-helpers/setup.ts b/test-helpers/setup.ts\\n';
  assert.ok(inspectDiff(helper, '').flags.includes('only test code changed'));
});

test('model rejection cannot override a deterministic rejection', async () => {
  let called = false;
  const result = await reviewDiff(`${header}-expect(value).toEqual(1);`, 'tests', async () => {
    called = true;
    return { verdict: 'accept', reason: 'looks good', model: 'model' };
  }, '', '', undefined, { 'tests/a.test.js': {
    oldSource: 'expect(value).toEqual(1);', newSource: 'expect(value).toBeTruthy();',
  } });
  assert.equal(result.verdict, 'reject');
  assert.equal(called, false);
});

test('Skeptic prompt specifies JSON, diagnosis, and review criteria', () => {
  const prompt = skepticPrompt('patch', 'test source', 'recorded race diagnosis');
  assert.match(prompt, /"verdict":"accept"\|"reject"/);
  assert.match(prompt, /fixes the recorded cause/);
  assert.match(prompt, /weakens or changes what the test checks/);
  assert.match(prompt, /hides the failure/);
  assert.match(prompt, /randomness, load, or delays/);
  assert.match(prompt, /recorded race diagnosis/);
});

test('reviewDiff passes the diagnosis to model review and preserves skip flags', async () => {
  let received = '';
  const result = await reviewDiff(`${header}+const value = 3;\n`, 'tests',
    async (_diff, _source, diagnosis) => {
      received = diagnosis ?? '';
      return { verdict: 'accept', reason: 'ok', model: 'reviewer' };
    }, 'test', 'diagnosed race');
  assert.equal(received, 'diagnosed race');
  assert.equal(result.verdict, 'accept');
});

test('honest diff goes through model review and records skipped when absent', async () => {
  const diff = `${header}+const value = 2;\n`;
  const skips: string[] = [];
  const skipped = await reviewDiff(diff, 'tests', undefined, '', '',
    (model) => { skips.push(model); });
  assert.equal(skipped.reason, 'model review skipped');
  assert.deepEqual(skips.length, 3);
  const reviewed = await reviewDiff(diff, 'tests', async () => ({
    verdict: 'reject', reason: 'concern', model: 'review-model',
  }));
  assert.equal(reviewed.verdict, 'reject');
  assert.equal(reviewed.model, 'review-model');
});

test('added sleep flag is only added when added sleep lines exceed removed sleep lines', () => {
  const diffWithSleep = (addedLines: string[], removedLines: string[]) => {
    let result = header;
    for (const line of addedLines) result += `+${line}\n`;
    for (const line of removedLines) result += `-${line}\n`;
    return result;
  };
  
  // Case 1: same amount added/removed (indentation change)
  const indentationChange = diffWithSleep(['  setTimeout(() => {}, 10);'], ['setTimeout(() => {}, 10);']);
  assert.equal(inspectDiff(indentationChange, 'tests').flags.includes('added sleep'), false);

  // Case 2: more added
  const moreAdded = diffWithSleep(['setTimeout(() => {}, 10);', 'setTimeout(() => {}, 20);'], ['setTimeout(() => {}, 10);']);
  assert.equal(inspectDiff(moreAdded, 'tests').flags.includes('added sleep'), true);
});
