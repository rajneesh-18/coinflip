import type { TestResult } from './ledger.js';
import type { ConditionProfile } from './conditions.js';
import { DockerExecutor } from './docker-executor.js';
import { FakeExecutor } from './fake-executor.js';

export interface Executor {
  execute(target: string, runId: string, batch: number, iteration: number,
    testFile?: string, profile?: ConditionProfile, seed?: number): Promise<TestResult[]>;
  cleanup?(runId: string): Promise<void>;
}

export { DockerExecutor, FakeExecutor };
