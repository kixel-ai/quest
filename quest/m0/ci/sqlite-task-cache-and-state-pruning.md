# [M] Move local task and dev-shell caches to sqliteCache and prune bloated local state

## Goal

Eliminate O(N) multi-thousand-file directory scans on every `quest test` pass and stop unbounded local cache/state file bloat across concurrent agents:

1. **Migrate the three remaining `diskCache` stores to `sqliteCache` and delete `diskCache` (`packages/cli/src/ci/task-cache.ts`, `packages/cli/src/sys/disk-cache.ts`)**: move `taskCache`, `devShellEnvCache`, and `dev-shell-drv` onto the existing WAL-backed `sqliteCache` (already used for `github.sqlite`), passing each legacy directory as `legacyPath` so old files are removed automatically on initialization, making `SQLITE_BUSY` on cache writes non-fatal for passing test runs, and deleting the file-per-entry `diskCache` implementation once it has no callers.
2. **Prune obsolete `cache-savings/` state automatically (`packages/cli/src/telemetry/flush.ts`)**: remove the deprecated `~/.local/state/quest/cache-savings` directory during daily telemetry maintenance so hosts do not keep 70+ MiB of dead logs indefinitely.
3. **Move `routing`/`role`/`started` daily sweeps off the synchronous hook write hot path without stranding non-ingest hosts (`packages/cli/src/review/routing.ts`, `packages/cli/src/telemetry/flush.ts`)**: stop running synchronous `statSync`/`readFileSync` sweeps across 15,000+ files inside `saveRouting`, `saveRole`, and `saveStarted`, while keeping cleanup active on *both* ingest-configured hosts (via `flush.ts` daily `Maintenance`) and hosts without an ingest target (via an O(1) `.swept` marker check triggering a detached background sweep, or skipping `started/` writes when no ingest target is configured).

Non-goals: changing the remote task-cache wire format, changing the 90-day repricing retention window for `routing`/`role`/`waits`, or altering `github.sqlite`.

## Plan

Verified during a read-only resource and concurrency audit on 2026-12-28 on a live workstation:

- `~/.cache/quest/tasks` contained **27,819 files (`246 MiB`)** backed by file-per-entry `diskCache`. Because `summed` starts as `undefined` in every fresh process (`packages/cli/src/sys/disk-cache.ts`), the first `cache.set()` of **every** `quest test` invocation runs `evict()`, performing `readdir()` plus 27,819 `stat()` calls (and racing with concurrent agents writing to the same directory). `diskCache` has only three production callers—all in `packages/cli/src/ci/task-cache.ts` (`dev-shell-drv`, `taskCache`, `devShellEnvCache`).
- `~/.local/state/quest` accumulated **261 MiB across 21,896 files**, including `74 MiB` in the deprecated `cache-savings/` directory (only removed on telemetry opt-out in `telemetry-config.ts`), plus `15,462` files (`62 MiB`) in `routing/`, `4,575` files (`19 MiB`) in `started/`, and `1,191` files (`4.8 MiB`) in `role/`. `packages/cli/src/review/routing.ts` (`sweepDaily()`) currently scans those directories synchronously inside hook/command writes (`saveRouting`/`saveRole`/`saveStarted`) whenever `.swept` is over 24h old. `keepStart` in `packages/cli/src/quest/hooks/dispatch.ts` writes `started/` even when no ingest target is configured, so moving cleanup exclusively to `flush.ts` would leave `started/` unpruned on non-ingest hosts.

Implementation details:

- **`packages/cli/src/ci/task-cache.ts`, `packages/cli/src/sys/disk-cache.ts`, and `docs/caching.md`:**
  - Replace `diskCache(...)` in `taskCache`, `devShellEnvCache`, and `cachedDevShell` (`dev-shell-drv`) with `sqliteCache(databasePath, parse, limit, legacyDir)`:
    - `tasks.sqlite` (limit `256 MiB`, `legacyPath`: `tasks`)
    - `dev-shell-env.sqlite` (limit `16 MiB`, `legacyPath`: `dev-shell-env`)
    - `dev-shell-drv.sqlite` (limit `16 MiB`, `legacyPath`: `dev-shell-drv`)
  - Verify single-UID `0o700` parent directory ownership/mode checks (`privateCacheDirectory` / `privateDirectory`) remain enforced before opening each SQLite database, and confirm `openSqliteCaches` closes handles cleanly on process exit (important on Windows, where `scripts/queue-build.ts` marks `packages/cli/src/sys/disk-cache.ts` Windows-sensitive).
  - **Busy-database resilience:** in `sqliteCache.set()` (or in `task-cache.ts` / `test.ts` `publishPass()`), treat `SQLITE_BUSY` after the 5-second `busy_timeout` as a skipped cache write (warning on stderr or dropping the cache write cleanly) rather than failing a green `quest test` run with `cannot record a pass in the task cache`.
  - Delete `diskCache()` from `packages/cli/src/sys/disk-cache.ts` once all callers are migrated.
  - Update all dependents of the old cache directory paths: `docs/caching.md` (lines 90, 102, 326–329), `packages/cli/test/disk-cache.test.ts`, `packages/cli/test/test-cache.test.ts`, `packages/cli/test/test-cargo.test.ts`, `packages/cli/test/test-remote.test.ts`, `packages/cli/test/test-shell.test.ts`, `packages/cli/test/test.test.ts`, and `packages/cli/test/test-shared.ts`.
- **`packages/cli/src/review/routing.ts` and `packages/cli/src/telemetry/flush.ts`:**
  - Export `sweepRoutingState(env, now)` from `packages/cli/src/review/routing.ts` covering `routing`, `role`, and `started`, and call it from `flush.ts` daily `Maintenance` alongside removing legacy `cache-savings/`.
  - Remove the synchronous directory scan from `keep()` and `saveStarted()`, keeping an O(1) `.swept` marker check that triggers a detached background sweep (using `unref()` / detached child) when `.swept` is older than 24 hours so hosts without an ingest target still prune `started/` without ever blocking hooks synchronously.
- **Verification:**
  - Unit tests for SQLite-backed `taskCache`, `devShellEnvCache`, and `dev-shell-drv` covering legacy directory cleanup on first open, concurrent WAL reads/writes, LRU eviction at `LIMIT`, corrupt-DB recovery, and a test holding an exclusive SQLite write lock proving `quest test` still exits 0 when a cache write hits `SQLITE_BUSY`.
  - Unit tests verifying `saveRouting`/`saveStarted` do not synchronously scan the directory, `flush.ts` daily maintenance sweeps expired `routing`/`role`/`started` entries and removes legacy `cache-savings/`, and hosts without an ingest target still prune expired `started/` entries via the detached sweep.
  - Run `just check` and `just test`.
