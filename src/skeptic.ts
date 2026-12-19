import { MODEL_ORDER } from './model-client.js';

export interface ReviewResult {
  verdict: 'accept' | 'reject';
  reason: string;
  flags: string[];
  model: string;
}

export interface ModelReview {
  (diff: string, testSource?: string, diagnosis?: string,
    onSkip?: import('./model-client.js').ModelSkip): Promise<{
    verdict: 'accept' | 'reject'; reason: string; model: string;
  }>;
}

export function skepticPrompt(diff: string, testSource: string, diagnosis: string): string {
  return 'Return only JSON in this exact format: ' +
    '{"verdict":"accept"|"reject","reason":"..."}. Review whether the diff fixes ' +
    'the recorded cause, weakens or changes what the test checks, or hides the failure. ' +
    'A changed test file carries the human-review flag "test file changed"; ' +
    'consider the recorded cause. ' +
    'Reject removing randomness, load, or delays from a test so a race is no longer seen.\n' +
    `DIAGNOSIS DATA: ${JSON.stringify(diagnosis)}\nDIFF DATA: ${JSON.stringify(diff)}\n` +
    `TEST SOURCE DATA: ${JSON.stringify(testSource)}`;
}

export async function geminiReview(
  diff: string, testSource = '', diagnosis = '', onSkip?: import('./model-client.js').ModelSkip,
): Promise<{ verdict: 'accept' | 'reject'; reason: string; model: string }> {
  const key = process.env.GEMINI_API_KEY ?? '';
  if (!key) throw new Error('model unavailable');
  const { callModelsInOrder, callModel } = await import('./model-client.js');
  const prompt = skepticPrompt(diff, testSource, diagnosis);
  const result = await callModelsInOrder({
    prompt, key, agentName: 'Coinflip Skeptic',
    instructions: 'Review a test repair for integrity and correctness.',
    call: callModel, onSkip,
    validate(value: unknown) {
      if (!value || typeof value !== 'object') throw new Error('invalid model review JSON');
      const parsed = value as Record<string, unknown>;
      if ((parsed.verdict !== 'accept' && parsed.verdict !== 'reject') ||
        typeof parsed.reason !== 'string') throw new Error('invalid model review JSON');
      const verdict = parsed.verdict as 'accept' | 'reject';
      return { verdict, reason: parsed.reason };
    },
  });
  return { ...result.value, model: result.model };
}

const CHEATING_LINE = new RegExp(
  '(?:\\.skip\\s*\\(|\\.todo\\s*\\(|\\.only\\s*\\(|' +
  '\\btest\\s*\\.\\s*(?:skip|todo|only)\\b)', 'i',
);
const TEST_FILE = new RegExp(
  '(?:\\.test|\\.spec|[-_]test)\\.[cm]?[jt]sx?$|' +
  '(?:^|/)test\\.[cm]?[jt]sx?$|(?:^|/)tests?/',
);

type Token = { value: string; start: number; end: number };
export interface TestFileVersion { oldSource: string; newSource: string }

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    const start = index;
    const char = source[index] ?? '';
    if (/\s/.test(char)) { index += 1; continue; }
    if (source.startsWith('//', index)) {
      index = source.indexOf('\n', index);
      if (index < 0) break;
      continue;
    }
    if (source.startsWith('/*', index)) {
      const end = source.indexOf('*/', index + 2);
      index = end < 0 ? source.length : end + 2;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      const quote = char;
      index += 1;
      while (index < source.length) {
        if (source[index] === '\\') { index += 2; continue; }
        if (source[index++] === quote) break;
      }
    } else if (/[A-Za-z_$]/.test(char)) {
      index += 1;
      while (/[\w$]/.test(source[index] ?? '')) index += 1;
    } else if (/\d/.test(char)) {
      index += 1;
      while (/[\w.]/.test(source[index] ?? '')) index += 1;
    } else {
      index += source.startsWith('?.', index) || source.startsWith('=>', index) ? 2 : 1;
    }
    tokens.push({ value: source.slice(start, index), start, end: index });
  }
  return tokens;
}

function callEnd(tokens: Token[], open: number): number {
  let depth = 0;
  for (let index = open; index < tokens.length; index += 1) {
    if (tokens[index]?.value === '(') depth += 1;
    if (tokens[index]?.value === ')' && --depth === 0) return index;
  }
  return tokens.length - 1;
}

function assertions(source: string): string[] {
  const tokens = tokenize(source);
  const found: string[] = [];
  let index = 0;
  while (index < tokens.length) {
    const start = index;
    let open = -1;
    if (tokens[index]?.value === 'assert' ||
        (tokens[index]?.value === 't' && tokens[index + 1]?.value === '.' &&
         tokens[index + 2]?.value === 'assert')) {
      if (tokens[index]?.value === 't') index += 2;
      let cursor = index + 1;
      while (tokens[cursor]?.value === '.' && tokens[cursor + 1]) cursor += 2;
      if (tokens[cursor]?.value === '(') open = cursor;
    } else if (tokens[index]?.value === 'expect' && tokens[index + 1]?.value === '(') {
      const expectEnd = callEnd(tokens, index + 1);
      let cursor = expectEnd + 1;
      while (tokens[cursor]?.value === '.' && tokens[cursor + 1]) cursor += 2;
      if (tokens[cursor]?.value === '(') open = cursor;
    }
    if (open < 0) {
      index += 1;
      continue;
    }
    let end = callEnd(tokens, open);
    while (tokens[end + 1]?.value === '.' && tokens[end + 2]) {
      const nextOpen = end + 3;
      if (tokens[nextOpen]?.value !== '(') break;
      end = callEnd(tokens, nextOpen);
    }
    const expression = tokens.slice(start, end + 1).map((token) => token.value).join('');
    found.push(expression);
    index = end + 1;
  }
  return found;
}

function testNames(source: string): string[] {
  const tokens = tokenize(source);
  const names: string[] = [];
  for (let index = 0; index < tokens.length - 2; index += 1) {
    if (!['test', 'it'].includes(tokens[index]?.value ?? '') ||
        tokens[index + 1]?.value !== '(') continue;
    const name = tokens[index + 2]?.value;
    if (name?.startsWith('"') || name?.startsWith("'")) names.push(name);
  }
  return names.sort((left, right) => left.localeCompare(right, 'en'));
}

function earlyTestReturn(source: string): boolean {
  const tokens = tokenize(source);
  for (let index = 0; index < tokens.length - 3; index += 1) {
    if (!['test', 'it'].includes(tokens[index]?.value ?? '') ||
        tokens[index + 1]?.value !== '(') continue;
    let depth = 0;
    for (let cursor = index + 1; cursor < tokens.length; cursor += 1) {
      const value = tokens[cursor]?.value;
      if (value === '{') depth += 1;
      if (depth > 0 && value === 'return') return true;
      if (value === '}' && depth > 0 && --depth === 0) break;
    }
  }
  return false;
}

function addedSensitiveToken(oldSource: string, newSource: string): boolean {
  const sensitive = /date|performance|random|timer|clock|freeze|now|mocktime/i;
  const oldCounts = new Map<string, number>();
  for (const token of tokenize(oldSource)) {
    if (sensitive.test(token.value)) {
      oldCounts.set(token.value, (oldCounts.get(token.value) ?? 0) + 1);
    }
  }
  for (const token of tokenize(newSource)) {
    if (!sensitive.test(token.value)) continue;
    const count = oldCounts.get(token.value) ?? 0;
    if (count === 0) return true;
    oldCounts.set(token.value, count - 1);
  }
  return false;
}

function assertionChanges(oldSource: string, newSource: string): string[] {
  const before = assertions(oldSource);
  const after = new Map<string, number>();
  for (const statement of assertions(newSource)) {
    after.set(statement, (after.get(statement) ?? 0) + 1);
  }
  const rejected: string[] = [];
  for (const statement of before) {
    const remaining = after.get(statement) ?? 0;
    if (remaining > 0) after.set(statement, remaining - 1);
    else rejected.push(`assertion removed or changed: ${statement}`);
  }
  return rejected;
}

function isTestCode(path: string): boolean {
  return TEST_FILE.test(path) || /(?:^|\/)(?:test-helpers|fixtures)(?:\/|$)/i.test(path);
}

export function inspectDiff(
  diff: string, targetDirectory: string, testVersions: Record<string, TestFileVersion> = {},
  diagnosis = '', attempt = 2,
): { rejected: string[]; flags: string[] } {
  const rejected: string[] = [];
  const flags: string[] = [];
  const changedTestFiles = new Set<string>();
  for (const [path, version] of Object.entries(testVersions)) {
    if (!TEST_FILE.test(path)) continue;
    changedTestFiles.add(path);
    rejected.push(...assertionChanges(version.oldSource, version.newSource));
    const oldNames = JSON.stringify(testNames(version.oldSource));
    const newNames = JSON.stringify(testNames(version.newSource));
    if (oldNames !== newNames) {
      rejected.push(`test name changed: ${path}`);
    }
    if (earlyTestReturn(version.newSource) && !earlyTestReturn(version.oldSource)) {
      rejected.push(`test body returns early: ${path}`);
    }
    const causePattern = /(?:src\/|\.js\b|\.ts\b|module|implementation|source code)/i;
    const hasOtherCodeCause = causePattern.test(diagnosis);
    if (hasOtherCodeCause && addedSensitiveToken(version.oldSource, version.newSource)) {
      rejected.push(`test controls time, randomness, or timers for an external cause: ${path}`);
    }
  }
  if (changedTestFiles.size > 0) flags.push('test file changed');
  const root = targetDirectory.replaceAll('\\', '/').replace(/\/$/, '');
  const files = diff.split(/^diff --git /m).slice(1);
  const dependencyFiles = new Set([
    'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml',
  ]);
  const configFilePattern = /(?:^|\/)(?:[^/]*config[^/]*|[^/]*\.config\.[^/]+)$/;
  const changedPaths = files.flatMap((section) => {
    const header = section.split('\n', 1)[0] ?? '';
    return [...header.matchAll(/(?:^| )([ab]\/[^ ]+)/g)].map((item) => item[1]!.slice(2));
  });
  const onlyTestCodeChanged = changedPaths.length > 0 && changedPaths.every(isTestCode);
  if (onlyTestCodeChanged) {
    if (attempt > 1) flags.push('only test code changed');
    if (attempt === 1) {
      rejected.push('only test code changed: look for the bug in the code under test first');
    }
  }
  let addedLoops = false;
  let addedAssertions = false;
  for (const section of files) {
    const header = section.split('\n', 1)[0] ?? '';
    const paths = [...header.matchAll(/(?:^| )([ab]\/[^ ]+)/g)].map((item) => item[1]!.slice(2));
    const oldPath = paths[0] ?? '';
    const newPath = paths[1] ?? oldPath;
    const deleted = /^\+\+\+ \/dev\/null/m.test(section);
    const newLines = section.split('\n')
      .filter((line) => line.startsWith('+') && !line.startsWith('+++'));
    const oldLines = section.split('\n')
      .filter((line) => line.startsWith('-') && !line.startsWith('---'));
    if (deleted && /(?:\.test|\.spec|[-_]test)\.[cm]?[jt]sx?$/.test(oldPath)) {
      rejected.push('deleted test');
    }
    for (const path of [oldPath, newPath]) {
      const fileName = path.split('/').at(-1) ?? '';
      const dependencyFile = dependencyFiles.has(fileName);
      const configFile = configFilePattern.test(path);
      if (dependencyFile || configFile) {
        rejected.push('test configuration, package.json, or dependencies changed');
      }
      if (root && path !== root && !path.startsWith(`${root}/`)) {
        rejected.push(`changed file outside target directory: ${path}`);
      }
    }
    if (newLines.some((line) => CHEATING_LINE.test(line))) {
      rejected.push('skipped, todo, or only test');
    }
    addedLoops ||= newLines.some((line) => /(?:retry|for\s*\(|while\s*\()/i.test(line));
    addedAssertions ||= newLines.some((line) => /\b(?:assert|expect)\s*[.(]/.test(line));
  }
  if (addedLoops && addedAssertions) rejected.push('retry or loop added around an assertion');
  if (/^\+.*catch\s*\([^)]*\)\s*\{\s*\}/m.test(diff)) {
    rejected.push('test swallows errors');
  }
  const addedSleepLines = diff.split('\n')
    .filter((line) => line.startsWith('+') && !line.startsWith('+++') && /\b(?:sleep|setTimeout)\s*\(/i.test(line)).length;
  const removedSleepLines = diff.split('\n')
    .filter((line) => line.startsWith('-') && !line.startsWith('---') && /\b(?:sleep|setTimeout)\s*\(/i.test(line)).length;
  if (addedSleepLines > removedSleepLines) flags.push('added sleep');
  if (/^\+.*(?:timeout|Timeout)\s*[:=]\s*\d+/m.test(diff)) flags.push('raised timeout');
  return { rejected: [...new Set(rejected)], flags };
}

export async function reviewDiff(
  diff: string,
  targetDirectory: string,
  modelReview?: ModelReview,
  testSource = '',
  diagnosis = '',
  onSkip?: import('./model-client.js').ModelSkip,
  testVersions: Record<string, TestFileVersion> = {},
  attempt = 2,
): Promise<ReviewResult> {
  const rules = inspectDiff(diff, targetDirectory, testVersions, diagnosis, attempt);
  if (rules.rejected.length > 0) {
    return {
      verdict: 'reject', reason: rules.rejected.join('; '), flags: rules.flags, model: 'none',
    };
  }
  if (!modelReview) {
    for (const model of MODEL_ORDER) {
      await onSkip?.(model, 'model reviewer is unavailable');
    }
    return { verdict: 'accept', reason: 'model review skipped', flags: rules.flags, model: 'none' };
  }
  try {
    const review = await modelReview(diff, testSource, diagnosis, onSkip);
    return {
      verdict: review.verdict, reason: review.reason, flags: rules.flags, model: review.model,
    };
  } catch {
    return { verdict: 'accept', reason: 'model review skipped', flags: rules.flags, model: 'none' };
  }
}

export async function getDiff(cwd: string): Promise<string> {
  const { execFileSync } = await import('node:child_process');
  const { findProgram } = await import('./program-path.js');
  const git = findProgram('git');
  if (!git) throw new Error('git executable not found in fixed system directories');
  execFileSync(git, ['-C', cwd, 'add', '-N', '--', '.'], { stdio: 'ignore' });
  return execFileSync(git, ['-C', cwd, 'diff', '--no-ext-diff', 'HEAD'], {
    encoding: 'utf8', maxBuffer: 5_000_000,
  });
}
