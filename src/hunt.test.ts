import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Ledger } from './ledger.js';
import { requireProgram } from './program-path.js';

const git = requireProgram('git');
import { runHunt } from './hunt.js';
import type { Executor } from './executor.js';

interface Fixture {
  directory: string;
  target: string;
  ledger: Ledger;
  id: string;
  originalCwd: string;
}

async function fixture(names = ['bug.test.js :: flaky']): Promise<Fixture> {
  const originalCwd = process.cwd();
  const directory = await mkdtemp(join(tmpdir(), 'coinflip-hunt-'));
  const target = join(directory, 'package');
  await mkdir(target, { recursive: true });
  await writeFile(join(target, 'bug.test.js'), 'test("flaky", () => {});\n');
  await writeFile(join(target, 'bug.js'), 'export const value = 0;\n');
  await writeFile(join(directory, '.gitignore'), '.coinflip/\nruns/\n');
  execFileSync(git, ['init', '-q'], { cwd: directory });
  execFileSync(git, ['config', 'user.name', 'Hunt test'], { cwd: directory });
  execFileSync(git, ['config', 'user.email', 'hunt@example.invalid'], { cwd: directory });
  execFileSync(git, ['add', '.'], { cwd: directory });
  execFileSync(git, ['commit', '-qm', 'initial'], { cwd: directory });
  process.chdir(directory);
  const ledger = new Ledger(join(directory, '.coinflip', 'ledger.sqlite'));
  return { directory, target, ledger, id: `hunt-${Date.now()}-${Math.random()}`,
    originalCwd };
}

async function cleanup(value: Fixture): Promise<void> {
  value.ledger.close();
  process.chdir(value.originalCwd);
  await rm(value.directory, { recursive: true, force: true });
}

function executor(names: string[], proof: (call: number) => 'passed' | 'failed' = () => 'passed') {
  let calls = 0;
  return {
    execute: async (_target: string, _id: string, _batch: number, iteration: number,
      testFile?: string) => {
      if (!testFile) {
        return names.map((name) => ({
          name, outcome: iteration === 0 ? 'passed' as const : 'failed' as const,
          reason: 'intermittent',
        }));
      }
      calls += 1;
      const status = proof(calls);
      return names.map((name) => ({
        name: `${testFile}${name.slice(name.indexOf(' :: '))}`,
        outcome: status, reason: status === 'failed' ? 'still flaky' : undefined,
      }));
    },
  } satisfies Executor;
}

function options(value: Fixture, testExecutor: Executor, overrides: {
  fixer?: (input: { worktree: string; briefPath: string; testName: string; attempt: number }) =>
    Promise<{ status: 'finished' | 'failed' | 'connection_lost' | 'timed_out' | 'usage_limit';
      output: string; changed: boolean; sessionId: string }>;
  modelReview?: (diff: string, source?: string) => Promise<{
    verdict: 'accept' | 'reject'; reason: string; model: string;
  }>;
  maxFlakes?: number;
  beforePhase?: (name: string, flake: { name: string; failed: number; total: number },
    attempt: number) => Promise<void>;
  connectionDelay?: (milliseconds: number) => Promise<void>;
  diagnoseCall?: (model: string, prompt: string, key: string, signal?: AbortSignal) =>
    Promise<string>;
} = {}) {
  process.env.GEMINI_API_KEY = 'test-key';
  return {
    id: value.id, target: value.target, batches: 1, batchSize: 2,
    maxFlakes: overrides.maxFlakes ?? 1,
    proveRuns: 1, ledger: value.ledger, executor: testExecutor,
    diagnoseCall: overrides.diagnoseCall ?? (async () => JSON.stringify({
      cause: 'timing', evidence: ['intermittent'], suggestedFix: 'make stable', category: 'race',
    })),
    fixer: overrides.fixer ?? (async ({ worktree }) => {
      await writeFile(join(worktree, 'package', 'bug.js'), 'export const value = 1;\n');
      return { status: 'finished', output: '', changed: true, sessionId: 'fake' };
    }),
    modelReview: overrides.modelReview ?? (async () => ({
      verdict: 'accept' as const, reason: 'approved', model: 'fake-review',
    })),
    beforePhase: overrides.beforePhase,
    connectionDelay: overrides.connectionDelay,
  };
}

async function run(
  value: Fixture,
  testExecutor: Executor,
  override: Parameters<typeof options>[2] = {},
) {
  await runHunt(options(value, testExecutor, override));
}

test('hunt fixes a flake on its first attempt and commits only the fix', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  const initialBranch = execFileSync(git, ['-C', value.directory, 'branch',
    '--show-current'], { encoding: 'utf8' }).trim();
  try {
    await run(value, executor(['bug.test.js :: flaky']));
    assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'fixed',
      JSON.stringify({ phases: value.ledger.phases(value.id),
        proofs: value.ledger.proofResults(value.id, 'bug.test.js :: flaky', 1) }));
    assert.deepEqual(value.ledger.phases(value.id).map((phase) => phase.phase), [
      'diagnose', 'fix', 'inspect', 'prove',
    ]);
    const targetHead = execFileSync(git, ['-C', value.directory, 'rev-parse', 'HEAD'],
      { encoding: 'utf8' }).trim();
    const targetBranch = execFileSync(git, ['-C', value.directory, 'branch',
      '--show-current'], { encoding: 'utf8' }).trim();
    const targetStatus = execFileSync(git, ['-C', value.directory, 'status', '--porcelain'],
      { encoding: 'utf8' });
    assert.equal(targetStatus, '');
    assert.equal(targetHead, value.ledger.getRun(value.id)?.commitId);
    assert.equal(targetBranch, initialBranch);
    const commit = value.ledger.phase(value.id, 'bug.test.js :: flaky', 'inspect', 1)?.commitId;
    assert.ok(commit);
    const tree = execFileSync(git, ['-C', value.directory, 'show', '--pretty=format:',
      '--name-only', commit], { encoding: 'utf8' });
    assert.deepEqual(tree.trim().split(/\r?\n/), ['package/bug.js']);
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('rejected fix is retried with saved feedback, then proven', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  const briefs: string[] = [];
  try {
    await run(value, executor(['bug.test.js :: flaky']), {
      fixer: async ({ worktree, briefPath, attempt }) => {
        briefs.push(await readFile(briefPath, 'utf8'));
        if (attempt === 1) {
          await writeFile(join(worktree, 'package', 'bug.test.js'),
            'test.skip("flaky", () => {});\n');
        } else {
          await writeFile(join(worktree, 'package', 'bug.js'), 'export const value = 1;\n');
        }
        return { status: 'finished', output: '', changed: true, sessionId: 'fake' };
      },
    });
    assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'fixed',
      JSON.stringify({ phases: value.ledger.phases(value.id),
        proofs: value.ledger.proofResults(value.id, 'bug.test.js :: flaky', 1) }));
    assert.match(briefs[1] ?? '', /skipped, todo, or only test/);
    assert.ok(briefs[0]?.endsWith(
      'Do not create or delete files, use git, or run anything else.'));
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('proof can fail once and the next attempt can pass', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  let proofCalls = 0;
  const briefs: string[] = [];
  const diagnosisPrompts: string[] = [];
  try {
    await run(value, executor(['bug.test.js :: flaky'], () => {
      proofCalls += 1;
      return proofCalls === 1 ? 'failed' : 'passed';
    }), {
      diagnoseCall: async (_model, prompt) => {
        diagnosisPrompts.push(prompt);
        return JSON.stringify({ cause: 'timing', evidence: ['intermittent'],
          suggestedFix: 'make stable', category: 'race' });
      },
      fixer: async ({ worktree, briefPath }) => {
        briefs.push(await readFile(briefPath, 'utf8'));
        await writeFile(join(worktree, 'package', 'bug.js'), 'export const value = 1;\\n');
        return { status: 'finished', output: '', changed: true, sessionId: 'fake' };
      },
    });
    assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'fixed');
    assert.equal(value.ledger.phase(value.id, 'bug.test.js :: flaky', 'prove', 1)?.state,
      'failed');
    assert.equal(value.ledger.phase(value.id, 'bug.test.js :: flaky', 'prove', 2)?.state,
      'completed');
    assert.ok((briefs[0] ?? '').includes(
      "--test-name-pattern='^flaky$' 'bug.test.js'"));
    assert.match(briefs[1] ?? '', /Failure message: still flaky/);
    assert.match(briefs[1] ?? '', /1 of 1 runs failed/);
    assert.match(briefs[1] ?? '', /Previous diff:[\s\S]*bug.js/);
    assert.match(briefs[1] ?? '', /try a different cause/);
    assert.equal(diagnosisPrompts.length, 2);
    assert.match(diagnosisPrompts[1] ?? '', /still flaky/);
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('lost worker connections retry the same attempt with injectable backoff', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  const delays: number[] = [];
  let calls = 0;
  try {
    await run(value, executor(['bug.test.js :: flaky']), {
      connectionDelay: async (milliseconds) => { delays.push(milliseconds); },
      fixer: async ({ worktree }) => {
        calls += 1;
        if (calls === 1) {
          return { status: 'connection_lost', output: 'worker exited 75',
            changed: false, sessionId: 'fake' };
        }
        await writeFile(join(worktree, 'package', 'bug.js'), 'export const value = 1;\\n');
        return { status: 'finished', output: '', changed: true, sessionId: 'fake' };
      },
    });
    assert.equal(calls, 2);
    assert.deepEqual(delays, [60_000]);
    assert.equal(value.ledger.phase(value.id, 'bug.test.js :: flaky', 'fix', 1)?.state,
      'completed');
    assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'fixed');
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('exhausted worker connection retries interrupt resumably after thirty minutes', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  const delays: number[] = [];
  let calls = 0;
  try {
    await assert.rejects(run(value, executor(['bug.test.js :: flaky']), {
      connectionDelay: async (milliseconds) => { delays.push(milliseconds); },
      fixer: async () => {
        calls += 1;
        return { status: 'connection_lost', output: 'worker exited 75',
          changed: false, sessionId: 'fake' };
      },
    }), /can be resumed/);
    assert.equal(calls, 6);
    assert.deepEqual(delays, [60_000, 120_000, 240_000, 480_000, 900_000]);
    assert.equal(delays.reduce((sum, delay) => sum + delay, 0), 30 * 60_000);
    assert.equal(value.ledger.phase(value.id, 'bug.test.js :: flaky', 'fix', 1)?.state,
      'interrupted');
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('model review skips are recorded as visible phase flags', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  try {
    await run(value, executor(['bug.test.js :: flaky']), {
      modelReview: async () => { throw new Error('reviewer unavailable'); },
    });
    const inspection = value.ledger.phase(value.id, 'bug.test.js :: flaky', 'inspect', 1);
    assert.ok(inspection?.flags.includes('model review skipped'));
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('a thrown fixer is retried without repeating completed diagnosis', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  let diagnosisCalls = 0;
  let fixerCalls = 0;
  const settings = options(value, executor(['bug.test.js :: flaky']), {
    fixer: async ({ worktree }) => {
      fixerCalls += 1;
      if (fixerCalls === 1) throw new Error('temporary failure');
      await writeFile(join(worktree, 'package', 'bug.js'), 'export const value = 1;\\n');
      return { status: 'finished', output: '', changed: true, sessionId: 'fake' };
    },
  });
  settings.diagnoseCall = async () => {
    diagnosisCalls += 1;
    return JSON.stringify({
      cause: 'timing', evidence: [], suggestedFix: 'stable', category: 'race',
    });
  };
  try {
    await assert.rejects(runHunt(settings), /temporary failure/);
    await runHunt({ ...settings, resume: true });
    assert.equal(diagnosisCalls, 1);
    assert.equal(fixerCalls, 2);
    assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'fixed');
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('each interrupted phase resumes without repeating completed phases', async () => {
  const oldKey = process.env.GEMINI_API_KEY;
  try {
    for (const interrupted of ['diagnose', 'fix', 'inspect', 'prove']) {
      const value = await fixture();
      const calls = new Map<string, number>();
      let shouldThrow = true;
      const settings = options(value, executor(['bug.test.js :: flaky']), {
        beforePhase: async (name) => {
          calls.set(name, (calls.get(name) ?? 0) + 1);
          if (name === interrupted && shouldThrow) {
            shouldThrow = false;
            throw new Error(`interrupt ${name}`);
          }
        },
      });
      try {
        await assert.rejects(runHunt(settings), new RegExp(`interrupt ${interrupted}`));
        await runHunt({ ...settings, resume: true });
        assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'fixed');
        assert.equal(calls.get('diagnose'), interrupted === 'diagnose' ? 2 : 1);
        assert.equal(calls.get('fix'), interrupted === 'diagnose' ? 1 :
          interrupted === 'fix' ? 2 : 1);
        assert.equal(calls.get('inspect'), interrupted === 'inspect' ? 2 : 1);
        assert.equal(calls.get('prove'), interrupted === 'prove' ? 2 : 1);
      } finally {
        await cleanup(value);
      }
    }
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
  }
});

test('inspection recovers a commit made before its ledger checkpoint', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  let committed = false;
  const settings = options(value, executor(['bug.test.js :: flaky']), {
    beforePhase: async (name) => {
      if (name !== 'inspect' || committed) return;
      const worktrees = execFileSync(git, ['-C', value.directory, 'worktree', 'list',
        '--porcelain'], { encoding: 'utf8' });
      const worktree = worktrees.split('\n')
        .find((line) => line.startsWith('worktree ') && line.includes(value.id))
        ?.slice('worktree '.length);
      assert.ok(worktree);
      execFileSync(git, ['-C', worktree, 'add', '-A']);
      execFileSync(git, ['-C', worktree, '-c', 'user.name=Hunt test', '-c',
        'user.email=hunt@example.invalid', 'commit', '-m', 'simulated phase crash']);
      committed = true;
      throw new Error('crash after commit');
    },
  });
  try {
    await assert.rejects(runHunt(settings), /crash after commit/);
    await runHunt({ ...settings, resume: true });
    const inspection = value.ledger.phase(value.id, 'bug.test.js :: flaky', 'inspect', 1);
    assert.equal(inspection?.verdict, 'recovered committed fix');
    assert.ok(inspection?.commitId);
    const parent = execFileSync(git, ['-C', value.directory, 'show', '-s', '--format=%P',
      inspection.commitId], { encoding: 'utf8' }).trim();
    assert.equal(parent, value.ledger.getRun(value.id)?.commitId);
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('three failed proofs end in needs_you', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  try {
    await run(value, executor(['bug.test.js :: flaky'], () => 'failed'));
    assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'needs_you');
    assert.equal(value.ledger.phases(value.id).filter((phase) => phase.phase === 'fix').length, 3);
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('usage limit interrupts and resumes the same attempt', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  let first = true;
  try {
    const settings = options(value, executor(['bug.test.js :: flaky']), {
      fixer: async ({ worktree }) => {
        if (first) {
          first = false;
          return { status: 'usage_limit', output: 'limit', changed: false, sessionId: 'fake' };
        }
        await writeFile(join(worktree, 'package', 'bug.js'), 'export const value = 1;\n');
        return { status: 'finished', output: '', changed: true, sessionId: 'fake' };
      },
    });
    await assert.rejects(runHunt(settings), /can be resumed/);
    assert.equal(value.ledger.phase(value.id, 'bug.test.js :: flaky', 'fix', 1)?.state,
      'interrupted');
    await runHunt({ ...settings, resume: true });
    assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'fixed',
      JSON.stringify({ phases: value.ledger.phases(value.id),
        proofs: value.ledger.proofResults(value.id, 'bug.test.js :: flaky', 1) }));
    assert.equal(value.ledger.phases(value.id).filter((phase) => phase.phase === 'fix').length, 1);
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('flake list is capped and preserves distinct nearly equal identities', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  try {
    const names = ['bug.test.js :: similar', 'bug.test.js :: similar 2',
      'bug.test.js :: similar 3', 'bug.test.js :: overflow'];
    await run(value, executor(names), { maxFlakes: 3 });
    assert.equal(value.ledger.savedFlakes(value.id).length, 3);
    assert.deepEqual(value.ledger.savedFlakes(value.id).map((flake) => flake.name), [
      'bug.test.js :: overflow', 'bug.test.js :: similar', 'bug.test.js :: similar 2',
    ]);
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});
