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
    'the recorded cause, weakens or changes what the test checks, or hides the failure.\n' +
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

const CHEATING_LINE = /(?:\.skip\s*\(|\.todo\s*\(|\.only\s*\(|\btest\s*\.\s*(?:skip|todo|only)\b)/i;
const ASSERTION_LINE = /(?:\bassert\.|\bexpect\s*\(|\.to(?:Be|Equal|StrictEqual|Throw|Match|Contain|Have|Truthy|Falsy))/;
const TEST_LINE = /\b(?:test|it)\s*\(/;

export function inspectDiff(diff: string, targetDirectory: string): {
  rejected: string[]; flags: string[];
} {
  const rejected: string[] = [];
  const root = targetDirectory.replaceAll('\\', '/').replace(/\/$/, '');
  const files = diff.split(/^diff --git /m).slice(1);
  let addedLoops = false;
  let addedAssertions = false;
  for (const section of files) {
    const header = section.split('\n', 1)[0] ?? '';
    const paths = [...header.matchAll(/(?:^| )([ab]\/[^ ]+)/g)].map((item) => item[1]!.slice(2));
    const oldPath = paths[0] ?? '';
    const newPath = paths[1] ?? oldPath;
    const deleted = /^\+\+\+ \/dev\/null/m.test(section);
    const newLines = section.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++'));
    const oldLines = section.split('\n').filter((line) => line.startsWith('-') && !line.startsWith('---'));
    if (deleted && /(?:\.test|\.spec|[-_]test)\.[cm]?[jt]sx?$/.test(oldPath)) {
      rejected.push('deleted test');
    }
    for (const path of [oldPath, newPath]) {
      if (/(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(path) ||
        /(?:^|\/)(?:[^/]*config[^/]*|[^/]*\.config\.[^/]+)$/.test(path)) {
        rejected.push('test configuration, package.json, or dependencies changed');
      }
      if (root && path !== root && !path.startsWith(`${root}/`)) {
        rejected.push(`changed file outside target directory: ${path}`);
      }
    }
    if (newLines.some((line) => CHEATING_LINE.test(line))) {
      rejected.push('skipped, todo, or only test');
    }
    const assertionDrops = oldLines.filter((line) => ASSERTION_LINE.test(line)).length -
      newLines.filter((line) => ASSERTION_LINE.test(line)).length;
    const testDrops = oldLines.filter((line) => TEST_LINE.test(line)).length -
      newLines.filter((line) => TEST_LINE.test(line)).length;
    if (assertionDrops > 0 || testDrops > 0) rejected.push('removed or weakened assertion or test');
    addedLoops ||= newLines.some((line) => /(?:retry|for\s*\(|while\s*\()/i.test(line));
    addedAssertions ||= newLines.some((line) => ASSERTION_LINE.test(line));
  }
  if (addedLoops && addedAssertions) rejected.push('retry or loop added around an assertion');
  if (/^\+.*catch\s*\([^)]*\)\s*\{\s*\}/m.test(diff)) {
    rejected.push('test swallows errors');
  }
  const flags: string[] = [];
  if (/^\+.*\b(?:sleep|setTimeout)\s*\(/im.test(diff)) flags.push('added sleep');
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
): Promise<ReviewResult> {
  const rules = inspectDiff(diff, targetDirectory);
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
