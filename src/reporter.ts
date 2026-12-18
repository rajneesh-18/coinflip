import { Transform } from 'node:stream';
import { inspect } from 'node:util';
import { relative } from 'node:path';

const PREFIX = 'COINFLIP_TEST_RESULT ';

interface TestEvent {
  type: string;
  data: {
    name: string;
    file?: string;
    nesting?: number;
    skip?: boolean | string;
    todo?: boolean | string;
    details?: {
      duration_ms?: number;
      type?: string;
      error?: unknown;
    };
  };
}

interface StartEvent {
  type: 'test:start';
  data: { name: string; file?: string; nesting?: number };
}

interface Result {
  file: string;
  suite: string;
  name: string;
  outcome: 'passed' | 'failed' | 'skipped';
  duration: number;
  message?: string;
}

function line(value: object): string {
  return `${PREFIX}${JSON.stringify(value)}\n`;
}

function errorMessage(error: unknown): string {
  return inspect(error, { depth: 5, breakLength: Infinity }).slice(0, 2000);
}

function relativeFile(file: string): string {
  return relative(process.cwd(), file).split('\\').join('/');
}

function suitePath(
  starts: Map<string, Map<number, string>>,
  file: string,
  nesting: number,
): string {
  const levels = starts.get(file);
  if (!levels) return '';
  return [...levels.entries()]
    .filter(([level]) => level < nesting)
    .sort(([left], [right]) => left - right)
    .map(([, name]) => name)
    .join(' > ');
}

function resultFor(
  event: TestEvent,
  starts: Map<string, Map<number, string>>,
): Result | undefined {
  const data = event.data;
  if (!data.file || data.details?.type === 'suite') return undefined;
  const file = relativeFile(data.file);
  const loadFailure = event.type === 'test:fail' && data.name === data.file;
  const name = loadFailure ? '(file)' : data.name;
  const suite = loadFailure ? '' : suitePath(starts, data.file, data.nesting ?? 0);
  const outcome = event.type === 'test:fail'
    ? 'failed'
    : data.skip || data.todo ? 'skipped' : 'passed';
  const message = event.type === 'test:fail' && data.details?.error !== undefined
    ? errorMessage(data.details.error)
    : undefined;
  return {
    file,
    suite,
    name,
    outcome,
    duration: data.details?.duration_ms ?? 0,
    ...(message ? { message } : {}),
  };
}

export default class CoinflipReporter extends Transform {
  private readonly starts = new Map<string, Map<number, string>>();
  private count = 0;

  constructor() {
    super({ writableObjectMode: true });
  }

  override _transform(
    chunk: TestEvent | StartEvent,
    _encoding: BufferEncoding,
    callback: () => void,
  ) {
    if (chunk.type === 'test:start') {
      const file = chunk.data.file;
      if (file) {
        const levels = this.starts.get(file) ?? new Map<number, string>();
        levels.set(chunk.data.nesting ?? 0, chunk.data.name);
        this.starts.set(file, levels);
      }
    }
    if (chunk.type === 'test:pass' || chunk.type === 'test:fail') {
      const result = resultFor(chunk, this.starts);
      if (result) {
        this.push(line({ type: 'result', ...result }));
        this.count += 1;
      }
    }
    callback();
  }

  override _flush(callback: () => void) {
    this.push(line({ type: 'summary', count: this.count }));
    callback();
  }
}

