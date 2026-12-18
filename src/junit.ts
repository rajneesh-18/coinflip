import type { TestResult } from './ledger.js';

export function parseJUnit(xml: string): TestResult[] {
  if (!/<testsuite\b/.test(xml) && !/<testsuites\b/.test(xml)) {
    throw new Error('Malformed JUnit XML');
  }
  const cases = [...xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)];
  if (cases.length === 0) throw new Error('Malformed JUnit XML: no test cases');
  return cases.map((match) => {
    const attributes = match[1] ?? '';
    const name = attributes.match(/\bname="([\s\S]*?)"/)?.[1] ?? 'unnamed';
    const body = match[2] ?? '';
    let outcome: TestResult['outcome'] = 'passed';
    if (/<(failure|error)\b/.test(body)) outcome = 'failed';
    else if (/<skipped\b/.test(body)) outcome = 'skipped';
    return { name: decodeXml(name), outcome };
  });
}

function decodeXml(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

export function isInfrastructureExit(code: number | null, signal: NodeJS.Signals | null): boolean {
  return signal !== null || (code !== 0 && code !== 1);
}
