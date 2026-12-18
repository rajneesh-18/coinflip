import type { Executor } from './executor.js';
import type { Ledger, TestResult } from './ledger.js';
import { log } from './log.js';
import { retryBatch } from './retry.js';
import { proofProfile, seedFor, type ConditionProfile } from './conditions.js';

export interface ProofResult {
  passed: boolean;
  runs: number;
  beforeCount: number;
  afterCount: number;
  reason: string;
}

export async function proveFix(options: {
  id: string;
  testName: string;
  testFile: string;
  target: string;
  proveRuns: number;
  batchSize: number;
  ledger: Ledger;
  executor: Executor;
  originalFlakes: Set<string>;
  writeLog?: typeof log;
  attempt?: number;
}): Promise<ProofResult> {
  const writeLog = options.writeLog ?? log;
  const beforeCount = options.ledger.flaky(options.id)
    .find((item) => item.name === options.testName)?.failed ?? 0;
  const bestCondition = proofProfile(options.ledger.conditionCounts(options.id, options.testName));
  const maxBatches = Math.ceil(options.proveRuns / options.batchSize) * 5;
  let batch = 0;
  while (batch < maxBatches) {
    const recorded = options.ledger.proofResults(
      options.id, options.testName, options.attempt ?? 1,
    );
    const realRuns = recorded.filter((item) => item.name === options.testName &&
      item.outcome !== 'infrastructure').length;
    if (realRuns >= options.proveRuns) break;
    if (options.ledger.hasProofBatch(options.id, options.testName, options.attempt ?? 1, batch)) {
      batch += 1;
      continue;
    }
    const remaining = options.proveRuns - realRuns;
    const size = Math.min(options.batchSize, remaining);
    const results = await retryBatch({
      delay: (milliseconds) => new Promise((done) => setTimeout(done, milliseconds)),
      onRetry: async (retry) => {
        await writeLog(options.id, `prove infrastructure retry ${retry} for batch ${batch}`);
      },
      execute: async () => {
        const memory = process.memoryUsage();
        options.ledger.recordActivity(options.id);
        await writeLog(options.id, `prove batch ${batch} started ` +
          `memory_rss_bytes=${memory.rss} memory_heap_used_bytes=${memory.heapUsed}`);
        const items: TestResult[][] = [];
        for (let iteration = 0; iteration < size; iteration += 1) {
          try {
            const runIndex = realRuns + iteration;
            const profile: ConditionProfile = runIndex % 3 === 2 ? 'normal' : bestCondition;
            const all = await options.executor.execute(
              options.target, options.id, batch, iteration, options.testFile, profile,
              seedFor(`${options.id}:${options.testName}:${profile}`, batch),
            );
            const originalFile = options.testName.split(' :: ')[0] ?? options.testName;
            const normalized = all.map((item) => item.name.startsWith(`${options.testFile} ::`)
              ? { ...item, name: `${originalFile}${item.name.slice(options.testFile.length)}` }
              : item);
            items.push(normalized.filter((item) =>
              item.name.startsWith(`${originalFile} ::`)));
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
      throw new Error(`Proof infrastructure failed; run can be resumed: ${message}`);
    });
    options.ledger.recordProofBatch(
      options.id, options.testName, options.attempt ?? 1, batch, results,
    );
    const failingFixed = results.flat().find((item) =>
      item.name === options.testName && item.outcome === 'failed');
    if (failingFixed) {
      const failureReason = failingFixed.reason ?? 'test failed';
      await writeLog(options.id, `prove failed ${options.testName}: ${failureReason}`);
      const proof = options.ledger.proofResults(
        options.id, options.testName, options.attempt ?? 1,
      );
      const afterCount = proof.filter((item) =>
        item.name === options.testName && item.outcome === 'failed').length;
      const runs = proof.filter((item) =>
        item.name === options.testName && item.outcome !== 'infrastructure').length;
      return {
        passed: false, runs, beforeCount, afterCount,
        reason: `fixed test failed: ${failureReason}; ${afterCount} of ${runs} runs failed`,
      };
    }
    await writeLog(options.id, `prove batch ${batch} recorded for ${options.testName}`);
    batch += 1;
  }
  const recorded = options.ledger.proofResults(
      options.id, options.testName, options.attempt ?? 1,
    );
  const testRuns = recorded.filter((item) => item.name === options.testName &&
    item.outcome !== 'infrastructure');
  const failures = recorded.filter((item) => item.outcome === 'failed' &&
    !options.originalFlakes.has(item.name));
  const passed = testRuns.length >= options.proveRuns &&
    testRuns.every((item) => item.outcome === 'passed') && failures.length === 0;
  const afterCount = testRuns.filter((item) => item.outcome === 'failed').length;
  return {
    passed, runs: testRuns.length, beforeCount, afterCount,
    reason: passed ? 'proof passed' : 'insufficient real runs or new failures in the file',
  };
}
