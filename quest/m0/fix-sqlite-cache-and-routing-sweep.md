# [S] Fix SQLite cache leaks and routing sweep bugs

## Goal

Fix the SQLite cache handle leaks, blocking legacy cache cleanup, `SQLITE_BUSY` asymmetry, and routing-sweep CLI/gating/backoff/TOCTOU bugs introduced in [#2909](https://github.com/kixel-ai/quest/pull/2909) and [#2912](https://github.com/kixel-ai/quest/pull/2912).

Non-goals: changing remote task-cache protocols or modifying Nix workflows and `mkFlake` checks (owned by [fix-nix-checks-and-cargo-cache.md](/quest/m0/ci/fix-nix-checks-and-cargo-cache.md)).

## Plan

Implementation details:

1. **SQLite cache handle leaks, lock safety & `SQLITE_BUSY` symmetry (`packages/cli/src/ci/task-cache.ts`, `test.ts`, `sys/disk-cache.ts` — [#2912](https://github.com/kixel-ai/quest/pull/2912), [#2909](https://github.com/kixel-ai/quest/pull/2909)):**
   - Wrap `sqliteCache(...)` usage in `cachedDevShell` and `cachedShellDelta` (`packages/cli/src/ci/task-cache.ts:785-850, 1267-1298`) and `cache` in `test()` (`packages/cli/src/ci/test.ts:1618`) in `try/finally { cache.close?.(); }` (or close before multi-minute `nix develop` subprocesses and reopen for `set()`) so handles never leak on cache hits, early returns, or errors (especially on Windows).
   - Move synchronous `rmSync(legacyPath, { recursive: true, force: true })` out of `create()`'s 30s `.init` lock (`packages/cli/src/sys/disk-cache.ts:177-201`) by renaming `legacyPath` aside inside the lock and deleting outside it (ignoring `ENOENT`). Use one fixed aside name that daily maintenance also removes, so an interrupted delete is retried.
   - Handle `SQLITE_BUSY` and `.init` lock timeouts symmetrically across `sqliteCache.get()` and `sqliteCache.set()` (with a brief warning rather than failing a green `quest test` on transient cache contention).
2. **Routing-state sweep CLI, gating, backoff & tests (`packages/cli/src/commands/records/sweep.ts`, `review/routing.ts`, `telemetry/flush.ts` — [#2912](https://github.com/kixel-ai/quest/pull/2912)):**
   - Pass `{ hidden: true }` to `parent.command("sweep", { hidden: true })` in `packages/cli/src/commands/records/sweep.ts:9` so the internal detached helper stays out of public `quest records --help`.
   - Gate `requestRoutingSweep()` (`packages/cli/src/review/routing.ts:121-145`) so it skips spawning detached `quest records sweep` when ingest is configured (matching `docs/telemetry/flush.md:36-37`), preserve `.sweep-request` on error in `sweepRoutingState()` (`routing.ts:117`) so `REQUEST_AGE` provides 1h failure backoff, fix the stale-marker `rmSync` + `wx` TOCTOU race (`routing.ts:127-129`), and avoid invoking `sweepRoutingState()` in `flush.ts:286` when `routingSweepDue()` is false.
   - Add unit tests covering `requestRoutingSweep()`, `routingSweepDue()`, error backoff, and `quest records sweep`, and asserting `saveRouting`/`saveStarted` do not scan synchronously.

Tests: unit tests in `packages/cli/test/disk-cache.test.ts`, `packages/cli/test/routing-files.test.ts`, and `packages/cli/test/test-cache.test.ts`; verify `just check` and `just test`.

## Related

- [Fix Nix workflow test selection, Bash 3.2 checks, and Cargo fixture cache key](/quest/m0/ci/fix-nix-checks-and-cargo-cache.md) - companion CI/Nix cleanup from `#2909`/`#2915`/`#2920`/`#2922`/`#2927`
