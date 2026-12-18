# Coinflip

Coinflip repeatedly runs a Node.js test suite and records each batch in a SQLite ledger. It
identifies tests that pass on some iterations and fail on others, while excluding infrastructure
failures from flake counts.

## Quick start

Requires Node.js 22.18+ and Docker. Build with `npm run build`, then run:

```sh
node dist/cli.js run --target ./demo/planted-flakes --batches 4 --batch-size 10 --run-id trial-1
node dist/cli.js status --run-id trial-1
```

Use `node dist/cli.js resume --run-id trial-1` to continue an interrupted run. The default image
is `node:22-alpine`; select another image with `--image`. The target is mounted read-only and runs
with networking disabled. The target must use Node's JUnit test reporter.

## Crash recovery

Each batch is committed transactionally to the ledger. Omega executes one batch per workflow
step and saves its complete checkpoint atomically (write, fsync, rename) after each superstep. On
resume, Coinflip resumes from that checkpoint. A batch tool checks the ledger before running, so
if a crash happens after a ledger commit but before its checkpoint, that batch is skipped rather
than recorded twice. If there is no checkpoint yet, the workflow starts at the beginning and the
ledger safely skips completed batches.

Infrastructure errors (including spawn failures, timeouts, Docker infrastructure exit codes and
invalid JUnit output) are stored with their reason and excluded from flaky-test totals.

## Development

Tests run with `npm test`; `npm run typecheck` checks types. Development-only fake-executor
controls are `COINFLIP_FAKE=1`, `COINFLIP_EXECUTIONS=<path>` for an independent execution record,
`COINFLIP_FAKE_DELAY=<milliseconds>`, and the test-only crash hook
`COINFLIP_TEST_CRASH_AFTER_LEDGER=<batch-index>`. These are not user configuration.

## Not built yet

There is no distributed worker/coordinator, hosted service, agent-based repair, SonarQube
integration, or pull-request automation. Docker behavior depends on the local Docker installation;
this project does not manage Docker images or containers outside its own run labels.
