# [XS] Raise test-server's wall-clock timeout and cap the test ClickHouse's pools

## Goal

`quest.toml`'s `[tests.test-server]` gets the 300 s wall-clock timeout `scripts/test.ts` uses, so CPU bounds catch regressions and wall-clock time catches only hangs. Each per-file test ClickHouse caps its thread and background pools, and a server that never logs `Ready for connections` fails with its log before the hook timeout instead of as an anonymous hook timeout.

Non-goals: the hook timeouts on the shared `public` pool ([kixel-ai/quest#1501](https://github.com/kixel-ai/quest/issues/1501)), fixed at their cause in [kixel-ai/quest#1533](https://github.com/kixel-ai/quest/pull/1533); sharing one ClickHouse server across the run (rejected 2026-12-06).

## Waiting

- Maintainer: Is this still wanted now that [kixel-ai/quest#1533](https://github.com/kixel-ai/quest/pull/1533) fixed the hook timeouts at their cause? The 2026-12-06 `/quest-import` decision chose a trimmed test config, pre-readiness cleanup and a 300 s timeout before the cause was known. The cause turned out to be per-table metadata fsyncs on the nixos public slots' disk-backed temp directory, not CPU. #1533 turns them off (`fsync_metadata: 0`; 7,017 syncs became 157 across the suite) and removes the temp directory whenever the server exits, including before it is ready. A cold test server is ready in about 0.2 s. The minimal config already creates no system log tables (only `merge_tree_settings` and `replicated_merge_tree_settings`), and idles at 163 threads and 278 MiB resident. The suite passes at 60 s pinned to one core (see #1533's Validation). This quest's remaining steps would loosen the hang signal fivefold and add a readiness deadline that no measured failure needs.
  - Drop (Recommended) - delete this quest; the 60 s timeout keeps catching hangs, and #1533 already covers cleanup
  - Build - raise the timeout to 300 s, cap the pools and add the readiness deadline as planned below

## Plan

- `quest.toml`: change `[tests.test-server]`'s `run` from `bun test --timeout 60000 packages/server` to `--timeout 300000`.
- `packages/server/test/clickhouse.ts`: cap the generated `config.yaml`'s server pools (`max_thread_pool_size`, `background_pool_size`, `background_schedule_pool_size`, and the other background pools the server starts) to what one test file needs, keeping dev-shell `tzdata` working. Before and after, measure each server's thread count and resident memory from `system.metrics` and `system.asynchronous_metrics`.
- `packages/server/test/clickhouse.ts`: give readiness a deadline shorter than the hook timeout. Past it, kill the server (its exit already removes the temp directory) and reject with the log so far.
- Tests: in `packages/server/test/clickhouse.test.ts`, a stand-in `clickhouse` that never logs readiness fails at the deadline with its log, leaving no process or directory.

## Related

- [#1501](https://github.com/kixel-ai/quest/issues/1501)
