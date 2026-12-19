import type { Executor } from './executor.js';
import type { Ledger, TestResult } from './ledger.js';
import { log } from './log.js';
import { retryBatch } from './retry.js';
import { seedFor, type ConditionProfile } from './conditions.js';

export interface ProofResult {
  passed: boolean;
  runs: number;
  beforeCount: number;
  afterCount: number;
  reason: string;
  condition: ConditionProfile;
  failingRuns: number;
  normalRuns: number;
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
  const attempt = options.attempt ?? 1;
  const beforeCount = options.ledger.flaky(options.id)
    .find((item) => item.name === options.testName)?.failed ?? 0;

  const reproducePhaseRecord = options.ledger.phases(options.id).find((p) =>
    p.testName === options.testName && p.phase === 'reproduce' && p.state === 'completed'
  );
  if (!reproducePhaseRecord || !reproducePhaseRecord.verdict) {
    throw new Error(`No successful reproduce record for ${options.testName}`);
  }
  const reproduceResult: { succeeded: boolean; scope: 'file' | 'run'; condition: ConditionProfile; failures: number; runs: number } = JSON.parse(reproducePhaseRecord.verdict);
  
  const bestCondition = reproduceResult.condition;
  const reproducingScope = reproduceResult.scope;
  
  const controlFailures = reproduceResult.failures;
  const controlRuns = reproduceResult.runs;
  
  const p = controlFailures / controlRuns;
  
  const n = p >= 1 ? 1 : Math.max(1, Math.ceil(Math.log(0.01) / Math.log(1 - p)));
  const failingRuns = Math.max(n, Math.ceil(options.proveRuns * 2 / 3));
  const normalRuns = options.proveRuns - Math.ceil(options.proveRuns * 2 / 3);

  if (n > 5 * options.proveRuns) {
      return { passed: false, runs: 0, beforeCount, afterCount: 0, reason: 'too rare to prove', condition: bestCondition, failingRuns: 0, normalRuns: 0 };
  }

  const parts: { start: number; profile: ConditionProfile; needed: number }[] = [
    { start: 0, profile: bestCondition, needed: failingRuns },
    { start: 500000, profile: 'normal', needed: normalRuns },
  ];
  for (const part of parts) {
    let batch = part.start;
    const profile = part.profile;
    const needed = part.needed;
    const maxPartBatches = 5 * Math.ceil(needed / options.batchSize);

    while (batch - part.start < maxPartBatches) {
      const proof = options.ledger.proofResults(options.id, options.testName, attempt);
      const done = proof.filter((item) =>
        item.name === options.testName &&
        item.outcome !== 'infrastructure' &&
        (part.start === 0 ? item.batch < 500000 : item.batch >= 500000)
      ).length;

      if (done >= needed) {
        break;
      }

      if (options.ledger.hasProofBatch(options.id, options.testName, attempt, batch)) {
        batch += 1;
        continue;
      }

      const size = Math.min(options.batchSize, needed - done);
      if (size <= 0) {
        break;
      }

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
              const targetFile = reproducingScope === 'file' ? options.testFile : undefined;
              const all = await options.executor.execute(
                options.target, options.id, batch, iteration, targetFile, profile,
                seedFor(`${options.id}:${options.testName}:${profile}`, batch),
              );
              const originalFile = options.testName.split(' :: ')[0] ?? options.testName;
              const normalized = all.map((item) => reproducingScope === 'file' && item.name.startsWith(`${options.testFile} ::`)
                ? { ...item, name: `${originalFile}${item.name.slice(options.testFile.length)}` }
                : item);
              
              items.push(normalized.filter((item) => reproducingScope === 'file' ? item.name.startsWith(`${originalFile} ::`) : true));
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
        options.id, options.testName, attempt, batch, results,
      );
      const failingFixed = results.flat().find((item) =>
        item.name === options.testName && item.outcome === 'failed');
      if (failingFixed) {
        const failureReason = failingFixed.reason ?? 'test failed';
        await writeLog(options.id, `prove failed ${options.testName}: ${failureReason}`);
        
        const proofRecord = options.ledger.proofResults(options.id, options.testName, attempt);
        const afterCount = proofRecord.filter((item) =>
          item.name === options.testName && item.outcome === 'failed').length;
        const runs = proofRecord.filter((item) =>
          item.name === options.testName && item.outcome !== 'infrastructure').length;
        const failingRunsCount = proofRecord.filter((item) =>
          item.name === options.testName &&
          item.outcome !== 'infrastructure' &&
          item.batch < 500000
        ).length;
        const normalRunsCount = proofRecord.filter((item) =>
          item.name === options.testName &&
          item.outcome !== 'infrastructure' &&
          item.batch >= 500000
        ).length;
          
        return {
          passed: false, runs, beforeCount, afterCount,
          reason: `fixed test failed: ${failureReason}; ${afterCount} of ${runs} runs failed`,
          condition: bestCondition,
          failingRuns: failingRunsCount,
          normalRuns: normalRunsCount,
        };
      }
      await writeLog(options.id, `prove batch ${batch} recorded for ${options.testName}`);
      batch += 1;
    }
  }
  
  const recorded = options.ledger.proofResults(options.id, options.testName, attempt);
  const failingRunList = recorded.filter((item) => item.name === options.testName &&
    item.outcome !== 'infrastructure' && item.batch < 500000);
  const normalRunList = recorded.filter((item) => item.name === options.testName &&
    item.outcome !== 'infrastructure' && item.batch >= 500000);
  const testRuns = recorded.filter((item) => item.name === options.testName &&
    item.outcome !== 'infrastructure');
  const failures = recorded.filter((item) => item.outcome === 'failed' &&
    item.name !== options.testName &&
    !options.ledger.hasFailedBefore(options.id, item.name) &&
    !options.originalFlakes.has(item.name));
  const passed = failingRunList.length >= failingRuns &&
    normalRunList.length >= normalRuns &&
    testRuns.every((item) => item.outcome === 'passed') && failures.length === 0;
  const afterCount = testRuns.filter((item) => item.outcome === 'failed').length;
  return {
    passed, runs: testRuns.length, beforeCount, afterCount,
    reason: passed ? 'proof passed' : 'insufficient real runs or new failures in the file',
    condition: bestCondition,
    failingRuns: failingRunList.length,
    normalRuns: normalRunList.length,
  };
}
