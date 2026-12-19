import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { Ledger } from './ledger.js';
import { requireProgram } from './program-path.js';

const git = requireProgram('git');
import { runHunt } from './hunt.js';
import { fixPhase } from './fix-phase.js';
import { writeReport } from './report.js';
import type { Executor } from './executor.js';
import type { PublisherDriver } from './phase-common.js';

interface Fixture {
  directory: string;
  target: string;
  ledger: Ledger;
  id: string;
  originalCwd: string;
}

async function fixture(
  names = ['bug.test.js :: flaky'],
  testSource = 'test("flaky", () => {});\n',
): Promise<Fixture> {
  const originalCwd = process.cwd();
  const directory = await mkdtemp(join(tmpdir(), 'coinflip-hunt-'));
  const target = join(directory, 'package');
  await mkdir(target, { recursive: true });
  await writeFile(join(target, 'bug.test.js'), testSource);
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

async function withFixture(body: (value: Fixture) => Promise<void>) {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'fake';
  try {
    await body(value);
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
}

function isOriginalCode(target: string): boolean {
  return execFileSync(git, ['-C', target, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim() === '1';
}

function executor(names: string[], proof: (call: number) => 'passed' | 'failed' = () => 'passed') {
  let calls = 0;
  return {
    execute: async (target: string, _id: string, _batch: number, iteration: number,
      testFile?: string) => {
      if (!testFile) {
        return names.map((name) => ({
          name, outcome: iteration === 0 ? 'passed' as const : 'failed' as const,
          reason: 'intermittent',
        }));
      }
      if (isOriginalCode(target)) {
        return names.map((name) => ({
          name: `${testFile}${name.slice(name.indexOf(' :: '))}`,
          outcome: 'failed' as const, reason: 'still flaky',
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
    Promise<{ status: 'finished' | 'failed' | 'connection_lost' | 'timed_out' | 'usage_limit' | 'permission_denied';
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
  publisher?: PublisherDriver;
  sonar?: { fetcher?: typeof fetch; now?: () => number;
    wait?: (milliseconds: number) => Promise<void> };
  minHours?: number;
  now?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
} = {}) {
  process.env.GEMINI_API_KEY = 'test-key';
  return {
    id: value.id, target: value.target, batches: 1, batchSize: 2,
    maxFlakes: overrides.maxFlakes ?? 1,
    proveRuns: 1, ledger: value.ledger, executor: testExecutor,
    diagnoseCall: overrides.diagnoseCall ?? (async () => JSON.stringify({
      cause: 'timing', evidence: ['intermittent'], suggestedFix: 'make stable',
      category: 'race', file: 'bug.test.js',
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
    ...(overrides.minHours ? { minHours: overrides.minHours } : {}),
    ...(overrides.now ? { now: overrides.now } : {}),
    ...(overrides.wait ? { wait: overrides.wait } : {}),
    ...(overrides.publisher ? { publish: 'owner/repo', sonarProject: 'owner_project',
      publisher: overrides.publisher, sonar: overrides.sonar } : {}),
  };
}

async function run(
  value: Fixture,
  testExecutor: Executor,
  override: Parameters<typeof options>[2] = {},
) {
  await runHunt(options(value, testExecutor, override));
}

test('Detective receives direct imported modules with repository-relative paths', async () => {
  const value = await fixture(['bug.test.js :: flaky'],
    'import { value } from "./bug.js";\ntest("flaky", () => assert.equal(value, 0));\n');
  const oldKey = process.env.GEMINI_API_KEY;
  try {
    let prompt = '';
    await runHunt(options(value, executor(['bug.test.js :: flaky']), {
      diagnoseCall: async (_model, content) => {
        prompt = content;
        return JSON.stringify({ cause: 'race', evidence: [], suggestedFix: 'fix',
          category: 'race', file: 'bug.js' });
      },
    }));
    assert.match(prompt, /\"path\":\"bug.js\"/);
    assert.match(prompt, /export const value = 0/);
    assert.match(prompt, /conditionRates/);
    assert.match(prompt, /normal.*failed.*1.*2/);
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('test-only fixes are rejected first, then kept flagged in outcome and report', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  let fixes = 0;
  let pullRequestBody = '';
  const publisher: PublisherDriver = {
    originMatches: () => true,
    defaultBranch: () => 'main',
    findPullRequest: () => undefined,
    push: () => undefined,
    createPullRequest: ({ body }) => {
      pullRequestBody = body;
      return { number: 11, url: 'https://example.invalid/11' };
    },
    hasComment: () => false,
    comment: () => undefined,
  };
  try {
    await run(value, executor(['bug.test.js :: flaky']), {
      publisher,
      sonar: {
        fetcher: async (input) => {
          const url = String(input);
          if (url.includes('project_pull_requests/list')) {
            const published = value.ledger.phase(value.id, 'bug.test.js :: flaky',
              'publish', 2);
            return new Response(JSON.stringify({ pullRequests: [{ key: '11',
              analysisDate: 'today', commit: { sha: published?.commitId } }] }));
          }
          if (url.includes('qualitygates/project_status')) {
            return new Response(JSON.stringify({ projectStatus: { status: 'OK' } }));
          }
          return new Response(JSON.stringify({ issues: [] }));
        },
      },
      fixer: async ({ worktree }) => {
        fixes += 1;
        await writeFile(join(worktree, 'package', 'bug.test.js'),
          `test("flaky", () => {}); // attempt ${fixes}\n`);
        return { status: 'finished', output: '', changed: true, sessionId: 'fake' };
      },
    });
    assert.equal(fixes, 2);
    const first = value.ledger.phase(value.id, 'bug.test.js :: flaky', 'inspect', 1);
    const second = value.ledger.phase(value.id, 'bug.test.js :: flaky', 'inspect', 2);
    assert.match(first?.verdict ?? '', /only test code changed: look for the bug/);
    assert.ok(second?.flags.includes('only test code changed'));
    assert.match(pullRequestBody,
      /Outcome: fixed in test code; check for a hidden bug/);
    assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'fixed_in_test_code');
    const report = await readFile(join(value.directory, 'runs', `${value.id}.report.md`), 'utf8');
    assert.match(report, /Outcome: fixed in test code; check for a hidden bug\./);
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('hunt fixes a flake on its first attempt and commits only the fix', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  const initialBranch = execFileSync(git, ['-C', value.directory, 'branch',
    '--show-current'], { encoding: 'utf8' }).trim();
  try {
    await run(value, executor(['bug.test.js :: flaky']));
    const report = await readFile(join(value.directory, 'runs', `${value.id}.report.md`), 'utf8');
    assert.match(report, /^not published/m);
    assert.match(report, /Outcome: proved fixed/);
    assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'fixed_not_published',
      JSON.stringify({ phases: value.ledger.phases(value.id),
        proofs: value.ledger.proofResults(value.id, 'bug.test.js :: flaky', 1) }));
    assert.deepEqual(value.ledger.phases(value.id).map((phase) => phase.phase), [
      'diagnose', 'fix', 'inspect', 'prove', 'reproduce',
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

test('a worker that exits early with a useful diff continues to inspection', async () => {
  await withFixture(async (value) => {
    await run(value, executor(['bug.test.js :: flaky']), {
      fixer: async ({ worktree }) => {
        await writeFile(join(worktree, 'package', 'bug.js'), 'export const value = 1;\\n');
        return { status: 'failed', output: 'worker exited 1', changed: true,
          sessionId: 'fake' };
      },
    });
    const phase = value.ledger.phase(value.id, 'bug.test.js :: flaky', 'fix', 1);
    assert.equal(phase?.state, 'completed');
    assert.equal(phase?.verdict, 'finished early, continuing to inspection');
  });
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
    assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'fixed_not_published',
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
          suggestedFix: 'make stable', category: 'race',
          file: 'bug.test.js' });
      },
      fixer: async ({ worktree, briefPath }) => {
        briefs.push(await readFile(briefPath, 'utf8'));
        await writeFile(join(worktree, 'package', 'bug.js'), 'export const value = 1;\\n');
        return { status: 'finished', output: '', changed: true, sessionId: 'fake' };
      },
    });
    assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'fixed_not_published');
    assert.equal(value.ledger.phase(value.id, 'bug.test.js :: flaky', 'prove', 1)?.state,
      'failed');
    assert.equal(value.ledger.phase(value.id, 'bug.test.js :: flaky', 'prove', 2)?.state,
      'completed');
    assert.ok((briefs[0] ?? '').includes(
      "--test-name-pattern='^flaky$' 'bug.test.js'"));
    assert.match(briefs[0] ?? '', /Suspected bug file: bug.test.js/);
    assert.match(briefs[0] ?? '', /Failure rates per condition: normal: failed 1 of 2/);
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
    assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'fixed_not_published');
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
      cause: 'timing', evidence: [], suggestedFix: 'stable', category: 'race', file: 'bug.test.js',
    });
  };
  try {
    await assert.rejects(runHunt(settings), /temporary failure/);
    const earlyReport = await readFile(
      join(value.directory, 'runs', `${value.id}.report.md`), 'utf8',
    );
    assert.match(earlyReport, /After: not proved/);
    assert.ok(!earlyReport.includes('Outcome: fixed.'));
    await runHunt({ ...settings, resume: true });
    assert.equal(diagnosisCalls, 1);
    assert.equal(fixerCalls, 2);
    assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'fixed_not_published');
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
        assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'fixed_not_published');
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
  await withFixture(async (value) => {
    await run(value, executor(['bug.test.js :: flaky'], () => 'failed'));
    assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'needs_you');
    assert.equal(value.ledger.phases(value.id).filter((phase) => phase.phase === 'fix').length, 3);
  });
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
    assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'fixed_not_published',
      JSON.stringify({ phases: value.ledger.phases(value.id),
        proofs: value.ledger.proofResults(value.id, 'bug.test.js :: flaky', 1) }));
    assert.equal(value.ledger.phases(value.id).filter((phase) => phase.phase === 'fix').length, 1);
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('Sonar failure continues on the fix commit and reuses the pull request', async () => {
  const value = await fixture(['bug.test.js :: @reviewer **inject**']);
  const oldKey = process.env.GEMINI_API_KEY;
  const createBodies: string[] = [];
  const createTitles: string[] = [];
  const events: string[] = [];
  let activePullRequest = false;
  let gateCalls = 0;
  const publisher: PublisherDriver = {
    originMatches: () => true,
    defaultBranch: () => 'main',
    findPullRequest: () => activePullRequest ? { number: 7, url: 'https://example.invalid/7' }
      : undefined,
    push: (_target, branch) => { events.push(`push:${branch}`); },
    createPullRequest: ({ body, title }) => {
      activePullRequest = true;
      createBodies.push(body);
      createTitles.push(title);
      return { number: 7, url: 'https://example.invalid/7' };
    },
    hasComment: (_target, _repo, _number, marker) => events.includes(marker),
    comment: (_target, _repo, _number, body) => { events.push(body); },
  };
  try {
    const flakeName = 'bug.test.js :: @reviewer **inject**';
    const settings = options(value, executor([flakeName]), {
      publisher,
      sonar: {
        wait: async () => undefined,
        fetcher: async (input) => {
          const url = String(input);
          if (url.includes('project_pull_requests/list')) {
            const first = value.ledger.phase(value.id, flakeName, 'publish', 1);
            const second = value.ledger.phase(value.id, flakeName, 'publish', 2);
            return new Response(JSON.stringify({ pullRequests: [{ key: '7', analysisDate: 'now',
              commit: { sha: second?.commitId ?? first?.commitId } }] }));
          }
          if (url.includes('qualitygates/project_status')) {
            gateCalls += 1;
            return new Response(JSON.stringify({ projectStatus: {
              status: gateCalls === 1 ? 'ERROR' : 'OK', conditions: [{ metricKey: 'bugs' }],
            } }));
          }
          return new Response(JSON.stringify({ issues: [{ rule: 'S8786',
            component: 'src/a.ts', line: 4, message: 'unsafe **message** @mention' }] }));
        },
      },
    });
    await runHunt(settings);
    assert.equal(value.ledger.outcome(value.id, flakeName), 'ready_for_review');
    assert.equal(value.ledger.phase(value.id, flakeName, 'gate', 1)?.state, 'failed');
    assert.equal(value.ledger.phase(value.id, flakeName, 'gate', 2)?.state, 'completed');
    assert.equal(createBodies.length, 1);
    assert.equal(events.filter((event) => event.startsWith('push:')).length, 2);
    assert.equal(createBodies[0]?.includes('@reviewer'), false);
    assert.equal(createBodies[0]?.includes('\\*\\*inject\\*\\*'), true);
    assert.equal(createBodies[0]?.includes('Coinflip never merges'), true);
    assert.match(createBodies[0] ?? '', /1 batches, batch size 2, 1 proof runs, 1 CPU/);
    assert.match(createBodies[0] ?? '', /image node:22\\-alpine/);
    assert.match(createBodies[0] ?? '', /Before: failed 1 of 2/);
    assert.match(createBodies[0] ?? '', /After: failed 0 of 1/);
    assert.equal(createTitles[0]?.includes('**'), true);
    assert.ok((createTitles[0]?.length ?? 0) <= 120);
    const passedComments = events.filter((event) =>
      event.includes('SonarQube quality gate passed'));
    assert.equal(passedComments.length, 1);
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('three Sonar gate failures end in needs_you and comment without closing the PR', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  let comments = 0;
  let created = 0;
  const publisher: PublisherDriver = {
    originMatches: () => true,
    defaultBranch: () => 'main',
    findPullRequest: () => created ? { number: 8, url: 'https://example.invalid/8' } : undefined,
    push: () => undefined,
    createPullRequest: () => {
      created += 1;
      return { number: 8, url: 'https://example.invalid/8' };
    },
    hasComment: () => false,
    comment: (_target, _repository, _number, body) => {
      comments += 1;
      assert.match(body, /status ERROR after 3 attempt/);
      assert.match(body, /S9999/);
      assert.doesNotMatch(body, /\*\*inject\*\*/);
      assert.doesNotMatch(body, /@reviewer/);
    },
  };
  try {
    const settings = options(value, executor(['bug.test.js :: flaky']), {
      publisher,
      sonar: {
        wait: async () => undefined,
        fetcher: async (input) => {
          const url = String(input);
          if (url.includes('project_pull_requests/list')) {
            const phases = value.ledger.phases(value.id).filter((phase) =>
              phase.phase === 'publish');
            const current = phases.at(-1);
            return new Response(JSON.stringify({ pullRequests: [{ key: '8', analysisDate: 'now',
              commit: { sha: current?.commitId } }] }));
          }
          if (url.includes('qualitygates/project_status')) {
            return new Response(JSON.stringify({ projectStatus: { status: 'ERROR',
              conditions: [{ metricKey: 'bugs', status: 'ERROR' }] } }));
          }
          return new Response(JSON.stringify({ issues: [{ rule: 'S9999',
            component: 'src/bad.ts', line: 2, message: '**inject** @reviewer' }] }));
        },
      },
    });
    await runHunt(settings);
    assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'needs_you');
    assert.equal(value.ledger.phases(value.id).filter((phase) => phase.phase === 'gate').length, 3);
    assert.equal(created, 1);
    assert.equal(comments, 1);
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('an unknown Sonar gate is terminal and never logs the token', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  const oldSonarToken = process.env.SONAR_TOKEN;
  process.env.SONAR_TOKEN = 'secret-sonar-token';
  let clock = 0;
  let diagnoses = 0;
  const comments: string[] = [];
  const publisher: PublisherDriver = {
    originMatches: () => true,
    defaultBranch: () => 'main',
    findPullRequest: () => ({ number: 11, url: 'https://example.invalid/11' }),
    push: () => undefined,
    createPullRequest: () => ({ number: 11, url: 'https://example.invalid/11' }),
    hasComment: () => false,
    comment: (_target, _repository, _number, body) => { comments.push(body); },
  };
  try {
    const settings = options(value, executor(['bug.test.js :: flaky']), {
      publisher,
      diagnoseCall: async () => {
        diagnoses += 1;
        return JSON.stringify({ cause: 'timing', evidence: [], suggestedFix: 'stable',
          category: 'race', file: 'bug.test.js' });
      },
      sonar: {
        now: () => clock,
        wait: async (milliseconds) => { clock += milliseconds; },
        fetcher: async () => new Response(JSON.stringify({ pullRequests: [] })),
      },
    });
    await runHunt(settings);
    assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'needs_you');
    assert.equal(value.ledger.phase(value.id, 'bug.test.js :: flaky', 'gate', 1)?.verdict
      .includes('"status":"UNKNOWN"'), true);
    assert.equal(diagnoses, 1);
    assert.match(comments[0] ?? '', /status UNKNOWN/);
    const log = await readFile(join(value.directory, 'runs', `${value.id}.log`), 'utf8');
    assert.equal(log.includes('secret-sonar-token'), false);
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    if (oldSonarToken === undefined) delete process.env.SONAR_TOKEN;
    else process.env.SONAR_TOKEN = oldSonarToken;
    await cleanup(value);
  }
});

test('publisher refuses mismatched origin before push or pull request creation', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  let pushes = 0;
  const publisher: PublisherDriver = {
    originMatches: () => false,
    defaultBranch: () => 'main',
    findPullRequest: () => undefined,
    push: () => { pushes += 1; },
    createPullRequest: () => { throw new Error('should not create a pull request'); },
    hasComment: () => false,
    comment: () => undefined,
  };
  try {
    await assert.rejects(runHunt(options(value, executor(['bug.test.js :: flaky']), {
      publisher, sonar: { fetcher: async () => new Response('{}') },
    })), /origin does not match/);
    assert.equal(pushes, 0);
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('monitoring discovers and repairs a new flake when a slot remains', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  let clock = Date.now();
  const flakyName = 'bug.test.js :: monitoring-only';
  const monitoringExecutor: Executor = {
    execute: async (target, _id, _batch, iteration, testFile) => {
      if (!testFile) {
        return [
          { name: 'bug.test.js :: flaky', outcome: iteration === 0 ? 'passed' : 'failed' },
          { name: flakyName, outcome: iteration === 0 ? 'passed' : 'failed' },
        ];
      }
      if (isOriginalCode(target)) {
        return [{ name: `${testFile} :: monitoring-only`, outcome: 'failed', reason: 'still flaky' }];
      }
      return [{ name: `${testFile} :: monitoring-only`, outcome: 'passed' }];
    },
  };
  try {
    const settings = options(value, monitoringExecutor, {
      maxFlakes: 2,
      minHours: 0.000001,
      now: () => clock,
      wait: async (milliseconds) => { clock += milliseconds; },
    });
    await runHunt(settings);
    assert.ok(value.ledger.savedFlakes(value.id).some((flake) => flake.name === flakyName));
    assert.equal(value.ledger.outcome(value.id, flakyName), 'fixed_not_published');
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('minimum monitoring time uses the injected clock and logs monitoring batches', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  let clock = Date.now();
  try {
    const settings = options(value, executor(['bug.test.js :: flaky']), {
      minHours: 0.000001,
      now: () => clock,
      wait: async (milliseconds) => { clock += milliseconds; },
    });
    await runHunt(settings);
    assert.ok(value.ledger.monitoringCount(value.id) > 0);
    const log = await readFile(join(value.directory, 'runs', `${value.id}.log`), 'utf8');
    assert.match(log, /monitoring batch=0 branch=original/);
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

test('monitoring resume continues from next batch without duplication or loss', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  let clock = Date.now();
  let batchesRun = 0;
  const monitoringExecutor: Executor = {
    execute: async (target, _id, batch, iteration, testFile) => {
      if (!testFile) {
        batchesRun = Math.max(batchesRun, batch + 1);
      }
      if (testFile && isOriginalCode(target)) {
        return [{ name: `${testFile} :: flaky`, outcome: 'failed', reason: 'still flaky' }];
      }
      return [{ name: 'bug.test.js :: flaky', outcome: iteration === 0 ? 'passed' : 'failed' }];
    },
  };
  try {
    let batchCount = 0;
    const settings = options(value, monitoringExecutor, {
      minHours: 1,
      now: () => clock,
      wait: async (milliseconds) => {
        clock += milliseconds;
        batchCount += 1;
        if (batchCount >= 2) {
          clock += 1000000000;
        }
      },
    });
    await runHunt(settings);
    const count1 = value.ledger.monitoringCount(value.id);
    assert.equal(batchesRun, 2);

    const ledger2 = new Ledger(join(value.directory, '.coinflip', 'ledger.sqlite'));
    clock = Date.now();
    let resumeBatchCount = 0;
    const settingsResume = {
      ...options(value, monitoringExecutor, {
        minHours: 1,
        now: () => clock,
        wait: async (milliseconds) => {
          clock += milliseconds;
          resumeBatchCount += 1;
          if (resumeBatchCount >= 2) {
            clock += 1000000000;
          }
        },
      }),
      ledger: ledger2,
      resume: true,
    };
    await runHunt(settingsResume);
    assert.equal(value.ledger.monitoringCount(value.id), count1 * 2);
    ledger2.close();
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('a diagnosis with 5000 characters and quotes and line breaks goes through the whole hunt', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  try {
    const longCause = 'cause "with quotes"\nand line breaks ' + 'x'.repeat(4900);
    const longFix = 'fix "quotes"\n' + 'y'.repeat(4900);
    const longEvidence = ['evidence "1"\n' + 'z'.repeat(600)];
    await run(value, executor(['bug.test.js :: flaky']), {
      diagnoseCall: async () => JSON.stringify({
        cause: longCause, evidence: longEvidence, suggestedFix: longFix,
        category: 'race', file: 'bug.test.js',
      }),
    });
    assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'fixed_not_published');
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('a ledger with a cut diagnosis can be resumed and finishes', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  try {
    value.ledger.setPhase(value.id, {
      testName: 'bug.test.js :: flaky', phase: 'diagnose', state: 'completed', attempts: 1,
      beforeCount: 1, afterCount: 1, verdict: '{"diagnosis":{"cause":"cut json ' + 'a'.repeat(2000),
      flags: [], model: 'none', durationMs: 0,
    });
    value.ledger.setPhase(value.id, {
      testName: 'bug.test.js :: flaky', phase: 'reproduce', state: 'completed', attempts: 1,
      beforeCount: 1, afterCount: 1, verdict: JSON.stringify({ succeeded: true, scope: 'file', condition: 'normal', failures: 1, runs: 1 }),
      flags: [], model: 'none', durationMs: 0,
    });
    await run(value, executor(['bug.test.js :: flaky']), {
      diagnoseCall: async () => JSON.stringify({ cause: 'should not be called', evidence: [], suggestedFix: 'fix', category: 'race', file: 'bug.test.js' }),
    });
    assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'fixed_not_published');
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('fix phase retries on permission_denied up to 3 times and includes required instructions', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  try {
    const headCommit = execFileSync(git, ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    value.ledger.createRun(value.id, value.target, headCommit, false, 1, 2);
    value.ledger.setPhase(value.id, {
      testName: 'bug.test.js :: flaky', phase: 'diagnose', state: 'completed', attempts: 1,
      beforeCount: 1, afterCount: 1, verdict: JSON.stringify({ diagnosis: { cause: 'cause', evidence: ['ev'], suggestedFix: 'fix', file: 'bug.test.js' } }),
      flags: [], model: 'none', durationMs: 0,
    });
    value.ledger.setPhase(value.id, {
      testName: 'bug.test.js :: flaky', phase: 'reproduce', state: 'completed', attempts: 1,
      beforeCount: 1, afterCount: 1, verdict: JSON.stringify({ succeeded: true, scope: 'file', condition: 'normal', failures: 1, runs: 1 }),
      flags: [], model: 'none', durationMs: 0,
    });
    let attempts = 0;
    const briefs: string[] = [];
    const context = {
      id: value.id,
      target: value.target,
      batchSize: 2,
      proveRuns: 300,
      ledger: value.ledger,
      executor: executor(['bug.test.js :: flaky']),
      fixer: async ({ briefPath }: { briefPath: string }) => {
        attempts += 1;
        briefs.push(await readFile(briefPath, 'utf8'));
        return { status: 'permission_denied' as const, output: '', changed: false, sessionId: 'perm' };
      },
    };
    await fixPhase(context, { name: 'bug.test.js :: flaky', failed: 1, total: 1 }, 1);
    assert.equal(attempts, 3);
    assert.match(briefs[0] ?? '', /Everything needed is installed\. Do not run npm install/);
    assert.match(briefs[1] ?? '', /Your last session was ended because it ran a command that is not allowed/);
    assert.match(briefs[2] ?? '', /Your last session was ended because it ran a command that is not allowed/);
    const phase = value.ledger.phase(value.id, 'bug.test.js :: flaky', 'fix', 1);
    assert.equal(phase?.state, 'failed');
    assert.equal(phase?.verdict, 'permission_denied');
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('all models report usage_limit for the whole run: ends after minHours, flake is pending and report has not finished line', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  let clock = Date.now();
  try {
    const settings = options(value, executor(['bug.test.js :: flaky']), {
      minHours: 1,
      now: () => clock,
      wait: async (milliseconds) => {
        clock += milliseconds;
        clock += 3600 * 1000 * 2;
      },
      fixer: async () => {
        return { status: 'usage_limit', output: 'limit', changed: false, sessionId: 'fake' };
      },
    });
    await runHunt(settings);
    assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'pending');
    assert.ok(value.ledger.monitoringCount(value.id) > 0);
    const reportPath = await writeReport(value.ledger, value.id);
    const report = await readFile(reportPath, 'utf8');
    assert.match(report, /Outcome: not finished, the free model limit was reached\./);
    assert.match(report, /1 not finished/);
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('usage_limit at first, then after 30 minutes the fixer works: flake ends as fixed_not_published and diagnosis ran only once', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  let clock = Date.now();
  let diagnoseCalls = 0;
  let first = true;
  try {
    const settings = options(value, executor(['bug.test.js :: flaky']), {
      minHours: 2,
      now: () => clock,
      wait: async (milliseconds) => {
        clock += milliseconds;
        clock += 30 * 60 * 1000;
      },
      diagnoseCall: async () => {
        diagnoseCalls += 1;
        return JSON.stringify({ cause: 'cause', evidence: ['ev'], suggestedFix: 'fix', file: 'bug.test.js' });
      },
      fixer: async ({ worktree }) => {
        if (first) {
          first = false;
          return { status: 'usage_limit', output: 'limit', changed: false, sessionId: 'fake' };
        }
        await writeFile(join(worktree, 'package', 'bug.js'), 'export const value = 1;\n');
        return { status: 'finished', output: '', changed: true, sessionId: 'fake' };
      },
    });
    await runHunt(settings);
    assert.equal(value.ledger.outcome(value.id, 'bug.test.js :: flaky'), 'fixed_not_published');
    assert.equal(value.ledger.phases(value.id).filter((p) => p.phase === 'diagnose').length, 1);
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});

test('repaired branch runs in correct target folder during monitoring', async () => {
  const value = await fixture();
  const oldKey = process.env.GEMINI_API_KEY;
  const name = 'bug.test.js :: flaky';
  const repairedFolders: string[] = [];
  const original = executor([name]);
  let clock = Date.now();
  const recordingExecutor: Executor = {
    execute: async (target, id, batch, iteration, testFile) => {
      if (testFile || isOriginalCode(target)) {
        return original.execute(target, id, batch, iteration, testFile);
      }
      repairedFolders.push(target);
      return [{ name, outcome: 'passed' }];
    },
  };
  try {
    await runHunt(options(value, recordingExecutor, {
      minHours: 1,
      now: () => clock,
      wait: async () => { clock += 2 * 60 * 60 * 1000; },
    }));
    assert.ok(repairedFolders.length > 0);
    for (const folder of repairedFolders) {
      assert.ok(folder.includes(join('.coinflip', 'worktrees')));
      assert.equal(basename(folder), 'package');
    }
    const stats = value.ledger.monitoringBranchStats(value.id, name, name);
    assert.ok(stats.total > 0);
    assert.equal(stats.failed, 0);
  } finally {
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
    await cleanup(value);
  }
});
