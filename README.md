# Coinflip

Your tests shouldn't be one.

Flaky tests pass on some iterations and fail on others without code changes. Coinflip runs the test
suite repeatedly overnight, detects intermittent failures, diagnoses causes, repairs code in worktrees,
and proves fixes. Pull requests with proven fixes, quality gate reports, and run reports wait in
the morning.

## How it works

1. Detect: Docker runs the test suite in batches across condition profiles, identifying tests that fail
   intermittently while excluding infrastructure errors.
2. Reproduce: Once per flaky test, Coinflip runs the original code under the condition with the highest failure rate, trying scope 'file' (only the file of the test) then scope 'run' (the same test files as detection). If it reproduces the failure, it uses that condition for proof.
3. Diagnose: The Detective inspects failing tests and test output to produce a diagnosis, cause, and evidence brief.
4. Fix: Fixer (= Tirion) reads the brief and applies a code repair inside a Git worktree.
5. Inspect: The Skeptic reviews the fix against integrity rules, checking for assertion changes, test
   skipping, or hidden failures.
6. Prove: Coinflip runs the test suite to verify the fix, with two-thirds of the runs under the reproduced condition and one-third under normal condition.
7. Publish: The publisher creates a Git branch, pushes it, and opens a GitHub pull request with
   detailed results.
8. SonarQube Quality Gate: SonarQube Cloud analyzes the pull request commit and evaluates the
   quality gate status.
9. Report: Coinflip writes a markdown report summarizing test outcomes, metrics, and statistics.

Agents never merge.

## Quick start

Requires Node.js 22.18+, Docker, Tirion signed in, optional `GEMINI_API_KEY` (used for AI worker
models in analysis and inspection; without it, model reviews are skipped), and `gh` only for
`--publish` (note that `--publish` and `--sonar-project` must be given together). Install
dependencies with `npm install` and build with `npm run build`.

Run the following commands on `demo/planted-flakes`:

```sh
node dist/cli.js run --target ./demo/planted-flakes --batches 4 --batch-size 10 --run-id trial-1
node dist/cli.js hunt --target ./demo/planted-flakes --batches 4 --batch-size 10 --run-id hunt-1
node dist/cli.js status --run-id trial-1
node dist/cli.js report --run-id hunt-1
```

The four flaky tests in `demo/planted-flakes` were planted for the demo. Worker models can be
configured with options such as `--worker-model google/gemini-3.5-flash-lite`.

## A night without a person

On 20 December 2026 Coinflip worked alone for 7 hours on `demo/planted-flakes`, from 18:00 to 01:00 IST, without a
restart. The four flaky tests there were planted on purpose. The log is [runs/night-1.log](runs/night-1.log) (times in
UTC), the morning report is [runs/night-1.report.md](runs/night-1.report.md).

| Flaky test | Proof of the repair | Original while monitoring | Repaired while monitoring |
|---|---|---|---|
| Concurrent balance changes | 0 of 300 failed | 1066 of 2500 failed | 0 of 2500 failed |
| Unique ids | 0 of 300 failed | 1249 of 2500 failed | 0 of 2500 failed |
| Order of job results | 0 of 300 failed | 1004 of 2500 failed | 0 of 2500 failed |
| Settings load | 0 of 300 failed | 1036 of 2500 failed | 0 of 2500 failed |

The repairs took the first 15 minutes; the rest of the time went into monitoring. What to know before trusting it:

- Publishing was off in this run, so no pull requests were opened and the SonarQube gate step did not run.
- The repair for the order of job results runs the jobs one after another. The order is right, but it is slower than
  running them together. A person should look at this before merging.

## Hunt options and test conditions

### Hunt options

| Option | Type | Default | Description |
|---|---|---|---|
| `--run-id` | string | required | Unique identifier for the run. |
| `--target` | string | required | Path to the target project directory. |
| `--batches` | number | `1` | Number of test execution batches. |
| `--batch-size` | number | `25` | Number of iterations per batch. |
| `--max-flakes` | number | `3` | Maximum number of flaky tests to repair. |
| `--min-hours` | number | none | Minimum hours to run. |
| `--prove-runs` | number | `300` | Number of proof runs to verify fixes. |
| `--image` | string | `node:22-alpine` | Docker image for test containers. |
| `--iteration-timeout` | number | `120` | Per-iteration timeout in seconds. |
| `--cpus` | number | `1` | CPU quota per container. |
| `--conditions` | string | `normal` | Comma-separated condition profiles. |
| `--node-arg` | string | none | Additional arguments for Node.js (multiple). |
| `--test-file` | string | none | Specific test file relative to target (multiple). |
| `--worker-model` | string | none | Worker model in provider/model format (multiple, e.g. `--worker-model google/gemini-3.5-flash-lite`). |
| `--publish` | string | none | GitHub repository for pull requests (`owner/repo`; requires `--sonar-project`). |
| `--sonar-project` | string | none | SonarQube project key (requires `--publish`). |

### Test conditions

| Condition Profile | Description |
|---|---|
| `normal` | Standard resource limits and tmpfs `/tmp`. |
| `low-cpu` | Restricted CPU limit (`0.25`), tmpfs `/tmp`, doubled timeout. |
| `disk-tmp` | `/tmp` on the container's disk, without background load. |
| `slow-disk` | Uses the container's disk for `/tmp` and has a background process that keeps writing and syncing files there, doubled timeout. |
| `busy` | Runs two background CPU burners, no memory load, tmpfs `/tmp`, doubled timeout. |
| `order` | Randomized test file order using seeded shuffle, tmpfs `/tmp`. |

## What it refuses to do

The Skeptic rejects repairs that weaken or change what tests check, hide failures, remove
randomness, load, or delays from tests so races are no longer seen, add skipped, todo, or only
annotations, delete tests, or alter assertions. On the first attempt, a fix that changes only test
code is rejected. On later attempts it may pass, but it is reported as "fixed in test code; check for
a hidden bug", never as plainly fixed. Proof requires zero failures across the configured proof
runs. Zero failures in N runs means a failure rate probably below 3/N at 95% confidence, not absolute
zero.

## Crash recovery and monitoring

Each test batch is committed transactionally to the SQLite ledger. Workflow checkpoints are saved
atomically after each step to record progress. On resume, Coinflip verifies the target's commit and
clean state against run creation. If a crash occurs after a ledger commit but before a checkpoint,
the ledger prevents duplicate work. Hunt resume checks recorded Fixer worker PIDs and start times
before terminating them safely. Worktrees are reset and reused PIDs are never signaled during
recovery. Ledger records for completed phases and proof batches prevent repeating finished work.
Crashes during workflow execution resume from the last saved checkpoint.

When `--min-hours` is used, after the repairs, the original and the repaired branches are tested
again and again until that many hours have passed since the start. If a repaired test fails again
during monitoring, the report states `Outcome: failed again while monitoring, needs human attention`,
along with monitoring run statistics.

## Limits

Only Node's built-in test runner is supported. No network access is permitted inside test containers
(`--network none`). Proof is statistical rather than absolute. When a worker model reaches its limit
(usage limit or quota exhaustion), Coinflip tries the next available `--worker-model`.
Without `--min-hours`, the run is interrupted when all worker models are used up.
With `--min-hours`, the run is not interrupted when all worker models are used up: testing goes on
and the open repairs are tried again every 30 minutes.

## AI tools used

- Tirion wrote the code, and it is the Fixer inside Coinflip.
- Claude Code was used for planning, written briefs, review and testing. It also supplied the exact code of a few tests that
  Tirion then put in.
- Models: Tirion ran on GPT-6 Luna (ChatGPT free plan) and on Gemini models (free tier). The Detective and the
  Skeptic use Gemini models.

## Development

Tests run with `npm test`. Type checking runs with `npm run typecheck`. Development-only
fake-executor controls are `COINFLIP_FAKE=1`, `COINFLIP_EXECUTIONS=<path>`,
`COINFLIP_FAKE_DELAY=<milliseconds>`, and the test-only crash hook
`COINFLIP_TEST_CRASH_AFTER_LEDGER=<batch-index>`.
