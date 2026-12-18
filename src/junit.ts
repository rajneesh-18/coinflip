import type { TestResult } from './ledger.js';

export function parseJUnit(xml: string, file = ''): TestResult[] {
  if (!/<testsuite\b/.test(xml) && !/<testsuites\b/.test(xml)) {
    throw new Error('Malformed JUnit XML');
  }
  // Node 22's JUnit reporter omits source filenames (classname is just "test"). We run each
  // discovered test file separately and supply that known path here rather than guessing it.
  const cases = [...xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)];
  if (cases.length === 0) throw new Error('Malformed JUnit XML: no test cases');
  const suites: string[] = [];
  const names: string[] = [];
  const tokens = /<\/?testsuite\b[^>]*>|<testcase\b[^>]*?(?:\/>|>[\s\S]*?<\/testcase>)/g;
  for (const token of xml.matchAll(tokens)) {
    const text = token[0];
    if (text.startsWith('</')) {
      suites.pop();
    } else if (text.startsWith('<testsuite')) {
      const name = text.match(/\bname="([\s\S]*?)"/)?.[1];
      suites.push(name ? decodeXml(name) : '');
    } else {
      const attributes = text.match(/^<testcase\b([^>]*?)(?:\/>|>)/)?.[1] ?? '';
      const name = decodeXml(attributes.match(/\bname="([\s\S]*?)"/)?.[1] ?? 'unnamed');
      const suitePath = suites.filter(Boolean).join(' > ');
      names.push([file, suitePath, name].filter(Boolean).join(' :: '));
    }
  }
  return cases.map((match, index) => {
    const body = match[2] ?? '';
    let outcome: TestResult['outcome'] = 'passed';
    if (/<(failure|error)\b/.test(body)) outcome = 'failed';
    else if (/<skipped\b/.test(body)) outcome = 'skipped';
    const message = body.match(/<(?:failure|error)\b([^>]*)>/)?.[1] ?? '';
    const detail = body.match(/<(?:failure|error)\b[^>]*>([\s\S]*?)<\/(?:failure|error)>/)?.[1] ?? '';
    const reason = decodeXml(message.match(/\bmessage="([\s\S]*?)"/)?.[1] ?? detail)
      .replace(/<[^>]*>/g, '').trim().slice(0, 2000);
    return { name: names[index] ?? `${file} :: unnamed`, outcome, ...(reason ? { reason } : {}) };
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
