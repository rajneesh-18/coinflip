import { appendFile } from 'node:fs/promises';
import type { Executor } from './executor.js';
import type { TestResult } from './ledger.js';

export class FakeExecutor implements Executor {
  constructor(
    private readonly script: (TestResult[] | Error)[] = [],
    private readonly record?: string,
    private readonly delayMs = 0,
  ) {}

  async execute(
    _target: string,
    _runId: string,
    batch: number,
    iteration: number,
  ): Promise<TestResult[]> {
    if (this.record) {
      await appendFile(this.record, `${batch},${iteration}\n`);
    }
    if (this.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    }
    const value = this.script.shift() ?? [{ name: 'stable', outcome: 'passed' as const }];
    if (value instanceof Error) throw value;
    return value;
  }
}
