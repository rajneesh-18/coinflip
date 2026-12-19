import type { Executor } from './executor.js';
import type { Ledger, TestResult } from './ledger.js';
import { log } from './log.js';
import { retryBatch } from './retry.js';
import type { ConditionProfile } from './conditions.js';

export async function runTestBatch(options: {
  size: number;
  scope: 'file' | 'run';
  testName: string;
  testFile: string;
  target: string;
  id: string;
  batch: number;
  profile: ConditionProfile;
  seed: number;
  ledger: Ledger;
  executor: Executor;
  onRetry: (retry: number) => Promise<void>;
  onStart?: () => Promise<void>;
  errorPrefix: string;
}): Promise<TestResult[][]> {
  const writeLog = log;
  return await retryBatch({
    delay: (milliseconds) => new Promise((done) => setTimeout(done, milliseconds)),
    onRetry: options.onRetry,
    execute: async () => {
      if (options.onStart) await options.onStart();
      const items: TestResult[][] = [];
      for (let iteration = 0; iteration < options.size; iteration += 1) {
        try {
          const targetFile = options.scope === 'file' ? options.testFile : undefined;
          const all = await options.executor.execute(
            options.target, options.id, options.batch, iteration, targetFile, options.profile,
            options.seed,
          );
          if (options.scope === 'file') {
            const originalFile = options.testName.split(' :: ')[0] ?? options.testName;
            const normalized = all.map((item) => item.name.startsWith(`${options.testFile} ::`)
              ? { ...item, name: `${originalFile}${item.name.slice(options.testFile.length)}` }
              : item);
            items.push(normalized.filter((item) => item.name.startsWith(`${originalFile} ::`)));
          } else {
            items.push(all);
          }
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          items.push([{ name: '__infrastructure__', outcome: 'infrastructure', reason }]);
        }
      }
      return items;
    },
    allInfrastructure: (items) => items.every((iteration) => iteration.length > 0 &&
      iteration.every((item) => item.outcome === 'infrastructure')),
  }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${options.errorPrefix}; run can be resumed: ${message}`);
  });
}
