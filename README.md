# Coinflip

Coinflip repeatedly runs a Node.js test suite and records each batch in a SQLite ledger. It
identifies tests that pass on some iterations and fail on others, while excluding infrastructure
failures from flake counts. The `demo/planted-flakes` target contains four intermittent defects in
source modules with tests that assert correct behavior, plus three stable tests.

## Quick start

Requires Node.js 22.18+ and Docker. Build with `npm run build`, then run:

```sh
node dist/cli.js run --target ./demo/planted-flakes --batches 4 --batch-size 10 --run-id trial-1
node dist/cli.js status --run-id trial-1
```

Use `node dist/cli.js resume --run-id trial-1` to continue an interrupted run. The default image
is `node:22-alpine`; select another image with `--image`. The target is mounted read-only and runs
with networking disabled. Each iteration runs the target's complete Node test suite in one
container, using Node's built-in test discovery unless `--test-file` is supplied. Coinflip's
reporter records individual leaf tests, including their source file and nested suite names. The
container has a
writable `/tmp`, UTC timezone, and one CPU by default; adjust the per-iteration timeout and CPU
quota with `--iteration-timeout <seconds>` (default `120`) and `--cpus <number>` (default `1`).

## Repair hunts

`coinflip hunt --target <dir> --run-id <id> [--batches N] [--batch-size N]
[--max-flakes 3] [--prove-runs 300] [--image X]` first detects flakes, then diagnoses,
repairs, inspects, and proves up to the configured number of flaky tests. Repair work happens in
Git worktrees; the target checkout is not edited. Briefs and worker session data are kept under
`.coinflip/work/<run-id>/`, outside those worktrees. The Fixer worker PID and process
start time are
written atomically to `worker.json`; the record is removed when the worker exits. Omega's session
record identifies the supervisor, not the spawned worker, so Coinflip starts Tirion through a small
wrapper that records the actual worker process. A successful proof is committed on the
repair branch
before proof and is reset if proof fails. Set `GEMINI_API_KEY` in the environment to enable
the Detective and model review. If no model is available, diagnosis uses an evidence-only brief and
the review records that it was skipped. Tirion runs with a clean inherited environment and manages
its own sandbox; Coinflip does not wrap its shell in an outer confinement. `status` includes phase
records and verdicts.

The repair workflow is intentionally separate from a quality gate: SonarQube, pull requests, and
the morning report are not implemented in this slice. Model-based review is skipped when no API key
is set or the model is unavailable.


## Crash recovery

Each batch is committed transactionally to the ledger. Omega executes one batch per workflow
step and saves its complete checkpoint atomically (write, fsync, rename) after each superstep. On
resume, Coinflip resumes from that checkpoint and refuses to run if the target's current commit or
dirty state differs from the state recorded at run creation. A batch tool checks the ledger before
running, so if a crash happens after a ledger commit but before its checkpoint, that batch is
skipped rather than recorded twice. If there is no checkpoint yet, the workflow starts at the
beginning and the ledger safely skips completed batches. On hunt resume, Coinflip checks a recorded
Fixer worker's PID and start time before signaling it. It terminates the group, waits up to five
seconds, then kills if needed. A worktree is reset when recovering a recorded worker. A reused
PID is never signaled. Phase and proof-batch ledger records prevent completed crew phases and proof
batches from running twice after a crash.

Crash-recovery tests SIGKILL child hunts during diagnose, fix, inspect, and prove, then resume each
in a fresh process. They check independent phase/proof records, worker cleanup, worktree and branch
counts, and the accepted commit. Fixer tests use a fake Tirion executable; no live model or Tirion
process is needed.

Infrastructure errors (including spawn failures, timeouts, Docker infrastructure exit codes and
missing or inconsistent reporter summaries) are excluded from flaky-test totals. If every iteration
in a batch fails for infrastructure reasons, the batch is not committed; Coinflip logs the failure
and retries with
exponential backoff up to five attempts. The run then exits with a resumable error. Partially
successful batches are committed, and `status` reports their infrastructure failure count.

## Development

Tests run with `npm test`; `npm run typecheck` checks types. Development-only fake-executor
controls are `COINFLIP_FAKE=1`, `COINFLIP_EXECUTIONS=<path>` for an independent execution record,
`COINFLIP_FAKE_DELAY=<milliseconds>`, and the test-only crash hook
`COINFLIP_TEST_CRASH_AFTER_LEDGER=<batch-index>`. These are not user configuration.

## Not built yet

There is no distributed worker/coordinator, hosted service, SonarQube integration, or
pull-request automation. The worker record and recovery flow protect the local Fixer process but do
not provide cross-host worker management. Docker behavior depends on the local Docker installation;
this project does not manage Docker images or containers outside its own run labels.
