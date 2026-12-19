import { runTestBatch } from './test-batch.js';
import type { Executor } from './executor.js';
import type { Ledger, TestResult } from './ledger.js';
import { log } from './log.js';
import { proofProfile, seedFor, type ConditionProfile } from './conditions.js';

export interface ReproduceResult {
  succeeded: boolean;
  scope?: 'file' | 'run';
  condition?: ConditionProfile;
  failures: number;
  runs: number;
  reason: string;
}

export async function reproduceTest(options: {
  id: string;
  testName: string;
  testFile: string;
  target: string;
  batchSize: number;
  ledger: Ledger;
  executor: Executor;
  writeLog?: typeof log;
  attempt?: number;
}): Promise<ReproduceResult> {
  const writeLog = options.writeLog ?? log;
  const attempt = options.attempt ?? 1;
  const bestCondition = proofProfile(options.ledger.conditionCounts(options.id, options.testName));
  const maxRuns = 30;
  const maxScopeBatches = 5 * Math.ceil(maxRuns / options.batchSize);

  const scopes: Array<'file' | 'run'> = ['file', 'run'];

  for (const scope of scopes) {
    let batch = 0;
    const batchOffset = scope === 'file' ? 0 : 1000;

    while (batch < maxScopeBatches) {
      const recorded = options.ledger.reproduceResults(options.id, options.testName, attempt, scope);
      const realRuns = recorded.filter((item) => item.name === options.testName &&
        item.outcome !== 'infrastructure').length;
      const currentFailures = recorded.filter((item) => item.name === options.testName &&
        item.outcome === 'failed').length;

      if (currentFailures >= 3 || realRuns >= maxRuns) {
        break;
      }

      const batchIndex = batchOffset + batch;
      if (options.ledger.hasReproduceBatch(options.id, options.testName, attempt, batchIndex, scope)) {
        batch += 1;
        continue;
      }

      const remaining = maxRuns - realRuns;
      const size = Math.min(options.batchSize, remaining);
      if (size <= 0) {
        break;
      }

      const results = await runTestBatch({
        size: size,
        scope: scope,
        testName: options.testName,
        testFile: options.testFile,
        target: options.target,
        id: options.id,
        batch: batchIndex,
        profile: bestCondition,
        seed: seedFor(`${options.id}:${options.testName}:${scope}:${bestCondition}`, batchIndex),
        ledger: options.ledger,
        executor: options.executor,
        onRetry: async (retry) => {
          await writeLog(options.id, `reproduce infrastructure retry ${retry} for batch ${batch} scope ${scope}`);
        },
        onStart: async () => {
          options.ledger.recordActivity(options.id);
        },
        errorPrefix: 'Reproduce infrastructure failed',
      });

      options.ledger.recordReproduceBatch(
        options.id, options.testName, attempt, batchIndex, scope, results,
      );

      batch += 1;
    }

    const finalRecorded = options.ledger.reproduceResults(options.id, options.testName, attempt, scope);
    const finalRuns = finalRecorded.filter((item) => item.name === options.testName &&
      item.outcome !== 'infrastructure').length;
    const finalFailures = finalRecorded.filter((item) => item.name === options.testName &&
      item.outcome === 'failed').length;

    if (finalFailures >= 1) {
      return {
        succeeded: true,
        scope,
        condition: bestCondition,
        failures: finalFailures,
        runs: finalRuns,
        reason: `reproduced in scope ${scope} under ${bestCondition}: ${finalFailures} failures in ${finalRuns} runs`,
      };
    }
  }

  return {
    succeeded: false,
    failures: 0,
    runs: 0,
    reason: 'could not reproduce',
  };
}
