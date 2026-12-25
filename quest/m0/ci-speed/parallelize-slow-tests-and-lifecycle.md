# [S] Parallelize lifecycle-check and server pages test loop

## Goal

Parallelize `scripts/release/lifecycle-check.ts` and `packages/server/test/pages.test.ts:61`'s sequential check loop so `lifecycle-js`, `lifecycle-bin`, release checks, and Windows tests finish ~2.5–3× faster without dropping any coverage.

Local profiling on `origin/main` showed `scripts/release/lifecycle-check.ts:65-145` running 3 layout fixtures, 33 `quest skill` spawns (11 repeated × 3 layouts), and 2 conflict fixtures sequentially via `execFileSync`/`spawnSync` (10.7–15.3 s Linux, 16.4 s Windows x64, 23–26 s Windows ARM64), and `packages/server/test/pages.test.ts:61` running its page checks sequentially (~21.4 s).

Non-goals: splitting single-file test suites (`packages/land`, `packages/cli`, `packages/server`, `tests/e2e`, which collide with `quest/m0/test-purge/*` re-merging and trimming those files — re-profile after `test-purge` lands if any straggler remains), or dropping assertions from any test or lifecycle check.

## Plan

Amended 2026-12-25 (afk, /quest-afk): ✅ narrowed from `[M]` to `[S]` covering `scripts/release/lifecycle-check.ts` parallelization and `packages/server/test/pages.test.ts:61`'s sequential loop, dropping the single-file test splits that collide with `m0/test-purge/*` (`#2465`, `#2478`) (rejected: deleting the quest; keeping conflicting test splits).

- **Parallelize `packages/server/test/pages.test.ts:61`:** convert the sequential check loop to `concurrent()` from `packages/server/test/clickhouse.ts` without splitting test files.
- **Parallelize `scripts/release/lifecycle-check.ts` (`:65-145`):**
  - Note [#2454](https://github.com/kixel-ai/quest/pull/2454) modifies lines 44–65 (price-catalog check above the layout loop); rebase cleanly around it if merged.
  - Hoist the `quest skill <name>` checks out of the 3-layout loop (`claude`, `agents`, `both`) — skill output is layout-independent — reducing 33 redundant spawns to 11 run concurrently.
  - Convert the 3 layout fixtures (`claude`, `agents`, `both`) and 2 conflict fixtures (`.claude`, `.agents`) from synchronous `execFileSync`/`spawnSync` loops into concurrent async workers (`Promise.all` using async `spawn`/`execFile`), preserving isolated per-fixture subdirectories with spaces in their names, CRLF assertions, git worktree coverage, conflict refusal checks, and `finally` cleanup.
- **Verification:**
  - Verify all assertions remain identical and record before/after wall times for `pages.test.ts`, `lifecycle-js`, and `lifecycle-bin` (target ~4 s Linux lifecycle).
  - Run `just check` and `just test`.

## Related

- [Collapse quest gate and supervise into a slot semaphore and scope wrapper](/quest/m0/collapse-gate.md) - replaces `packages/cli/test/gate.test.ts`
