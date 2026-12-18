import type { TestResult } from './ledger.js';

const PREFIX = 'COINFLIP_TEST_RESULT ';

interface ReporterResult {
  type: 'result';
  file: string;
  suite: string;
  name: string;
  outcome: 'passed' | 'failed' | 'skipped';
  duration: number;
  message?: string;
}

interface ReporterSummary {
  type: 'summary';
  count: number;
}

function fullName(result: ReporterResult): string {
  return [result.file, result.suite, result.name].filter(Boolean).join(' :: ');
}

function parseLine(line: string): ReporterResult | ReporterSummary | undefined {
  if (!line.startsWith(PREFIX)) return undefined;
  try {
    const value = JSON.parse(line.slice(PREFIX.length)) as ReporterResult | ReporterSummary;
    if (value.type === 'summary' && Number.isSafeInteger(value.count) && value.count >= 0) {
      return value;
    }
    if (value.type !== 'result' || typeof value.file !== 'string' ||
      typeof value.suite !== 'string' || typeof value.name !== 'string' ||
      !['passed', 'failed', 'skipped'].includes(value.outcome) ||
      typeof value.duration !== 'number') return undefined;
    return value;
  } catch {
    return undefined;
  }
}

export function parseReporterOutput(output: string): TestResult[] {
  const results: TestResult[] = [];
  let summary: number | undefined;
  for (const line of output.split(/\r?\n/)) {
    const parsed = parseLine(line);
    if (!parsed) continue;
    if (parsed.type === 'summary') summary = parsed.count;
    else {
      results.push({
        name: fullName(parsed),
        outcome: parsed.outcome,
        ...(parsed.message ? { reason: parsed.message.slice(0, 2000) } : {}),
      });
    }
  }
  if (summary === undefined) throw new Error('missing reporter summary');
  if (summary !== results.length) {
    throw new Error(
      `reporter result count mismatch: expected ${summary}, received ${results.length}`,
    );
  }
  return results;
}
