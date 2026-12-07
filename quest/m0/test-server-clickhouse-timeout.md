# [S] Fix packages/server ClickHouse test timeouts and process leaks under load

## Goal

`packages/server`'s ClickHouse-backed test suite passes reliably under shared-host CPU load (unblocking the move back to the shared `public` runner pool) without hitting a tight 60 s wall-clock hook timeout or leaking `clickhouse` child processes and temp directories on timeout or abort.

Non-goals: dropping real ClickHouse checks from `packages/server/test/`, switching the runner pool in this PR (owned by [Move queue-build onto the public runner pool](/quest/m1/queue-build-public-pool.md)), or changing `quest gate`'s priority rules.

## Plan

Triggered after [kixel-ai/quest#1481](https://github.com/kixel-ai/quest/pull/1481) moved `queue-build.yml` onto the shared `public` pool (reverted in [kixel-ai/quest#1502](https://github.com/kixel-ai/quest/pull/1502)): `quest.toml`'s `[tests.test-server]` runs `bun test --timeout 60000 packages/server` while spawning 5-6 cold default-config `clickhouse server` instances in `beforeAll` under `QUEST_GATE_PRIORITY=1`, and `packages/server/test/clickhouse.ts` returns `{ stop }` only after `"Ready for connections"`, so a `beforeAll` timeout leaves the child process (`killed 1 dangling process`) and `quest-clickhouse-*` temp dir leaked.

Decided 2026-12-06 (maintainer, `/quest-import` of [kixel-ai/quest#1501](https://github.com/kixel-ai/quest/issues/1501)): ✅ keep per-file ClickHouse servers with a trimmed test `config.yaml`, pre-readiness cleanup registration, and a 300 s wall-clock timeout (rejected: sharing one ClickHouse server across the run with per-file databases).

- Measure ClickHouse startup, migration, and seeding phases under load first (reusing the controlled CPU-cap approach from [kixel-ai/quest#1438](https://github.com/kixel-ai/quest/pull/1438)) to confirm where time goes.
- Trim `packages/server/test/clickhouse.ts`'s generated `config.yaml` to disable unnecessary system log tables and cap server thread/background pools so each per-file instance boots cheaply under shared-host load while keeping dev-shell `tzdata` working.
- Register the spawned `clickhouse` child PID and temp directory for cleanup *before* awaiting readiness (including a `process.on("exit")` guard and diagnostic readiness deadline reporting which phase stalled), so a timeout or abort before readiness never leaves a dangling process or temp dir.
- Fix the unawaited `other.stop()` in `packages/server/test/schema.test.ts`'s `finally` block.
- Raise `[tests.test-server]` in `quest.toml` from `--timeout 60000` to `--timeout 300000` (matching `scripts/test.ts`, where CPU bounds catch real regressions and wall-clock only catches hangs under load).
- Tests: cover a never-ready child failing with phase diagnostics while still terminating the child and removing its temp dir, and verify `packages/server` passes under a CPU-constrained run.

## Closes

- [#1501](https://github.com/kixel-ai/quest/issues/1501)
