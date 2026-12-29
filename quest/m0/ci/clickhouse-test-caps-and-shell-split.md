# [S] Throttle nix/server-check ClickHouse, cap test ClickHouse pools, and decouple non-server packages from devShells.server

## Goal

Cut ClickHouse CPU, fsync, memory, and 1.4 GiB closure overhead during concurrent local and merge-queue runs:

1. **Apply single-thread and no-fsync profile settings in `nix/server-check.nix`**: configure `fsync_metadata: 0`, `async_insert: 0`, and `max_threads: 1` in `users.yaml`, matching `packages/server/test/clickhouse.ts`.
2. **Bound test ClickHouse server memory and non-MergeTree background thread pools (`packages/server/test/clickhouse.ts`, `nix/server-check.nix`)**: add empirically sized server-level memory and background-schedule-pool caps so multiple simultaneous ClickHouse test instances (`test-server-packages`, `package-server`, and private per-file test servers across concurrent agents) cannot each allocate default 90%-RAM memory ceilings or 128-thread schedule pools.
3. **Decouple non-server JS packages from `devShells.server` (`quest.toml`)**: split `[tests.test-packages]` so the 6 JS workspace packages that never touch ClickHouse (`cli`, `core`, `github`, `land`, `protocol`, `test-support`) run in `dev_shell = "test"`, while only `@kixel-ai/quest-server` and `@kixel-ai/quest-e2e` run in `dev_shell = "server"`, with a mechanical check ensuring every JS workspace package belongs to exactly one of the two tasks.

Non-goals: removing `pkgs.clickhouse` from `devShells.default` if interactive server testing expects it (can be revisited separately), altering production ClickHouse server configuration outside test/check harnesses, or adding new `quest.toml` schema fields.

## Plan

Verified during a read-only resource and concurrency audit on 2026-12-28:

- `nix/server-check.nix` writes `profiles: { default: {} }` in `users.yaml`, omitting the tuning documented in `packages/server/test/clickhouse.ts` where default ClickHouse settings caused migrations alone to spend `40s` of CPU (`39s` wall on one free core) instead of `3s` plus thousands of synchronous metadata `fsync`s. On a 128-core host, every `package-server` check fans migrations across all cores with full metadata fsyncs.
- Both `packages/server/test/clickhouse.ts` and `nix/server-check.nix` set only `mark_cache_size: 67108864` (64 MiB), leaving `max_server_memory_usage_to_ram_ratio` (default 90% of host RAM) and `background_schedule_pool_size` (default 128 threads) unbounded across 3+ simultaneous ClickHouse servers per `just gate` run (plus private `startClickHouse()` instances in `clickhouse.test.ts`, `volume.test.ts`, and `tests/e2e/schema-migrate.test.ts`).
- `nix path-info -Sh` measured `/nix/store/...-clickhouse-26.10.4.207-stable` at **1.4 GiB**. Because `[tests.test-packages]` in `quest.toml` uses `dev_shell = "server"` for all 8 JS packages, any ClickHouse or `tzdata` bump invalidates the task cache for all 6 non-server packages and forces their runs to depend on the 1.4 GiB ClickHouse closure.

Implementation details:

- **`nix/server-check.nix` and `packages/server/test/clickhouse.ts`:**
  - In `nix/server-check.nix`, set `profiles.default` in `users.yaml` to `{ fsync_metadata: 0, async_insert: 0, max_threads: 1 }` (matching `packages/server/test/clickhouse.ts`).
  - Leave `background_pool_size` at ClickHouse's default (lowering it below MergeTree's `number_of_free_entries_in_pool_to_execute_mutation` default of 20 causes ClickHouse `BAD_ARGUMENTS` errors unless MergeTree settings are also lowered), and instead cap `background_schedule_pool_size` (e.g., `4`), `background_fetches_pool_size: 1`, `background_move_pool_size: 1`, and `max_server_memory_usage`.
  - Measure peak ClickHouse server memory under both `packages/server` (`--parallel=6`, noting `packages/server/src/migrate.ts` allows 1 GB per reader query) and `packages/server/test/volume.test.ts` before picking `max_server_memory_usage`, sizing the cap with comfortable headroom above the measured peak and documenting the measurement in a comment.
- **`quest.toml`:**
  - Keep `[tests.test-packages]` with `dev_shell = "test"` and `exclude_units = ["@kixel-ai/quest-server", "@kixel-ai/quest-e2e"]` (keeping `@kixel-ai/quest-cli` and `@kixel-ai/quest-protocol` `unit_inputs`).
  - Add `[tests.test-server-packages]` with `tags = ["test"]`, `dev_shell = "server"`, `tier = "gate"`, `workspace = "js"`, `inputs = ["packages/test-support/src/"]`, `exclude_units = ["@kixel-ai/quest-cli", "@kixel-ai/quest-core", "@kixel-ai/quest-github", "@kixel-ai/quest-land", "@kixel-ai/quest-protocol", "@kixel-ai/quest-test-support"]`, `run = 'bun run --elide-lines=0 $QUEST_BUN_FILTERS test'`, and `[tests.test-server-packages.unit_inputs]` for `"@kixel-ai/quest-server" = ["justfile"]`.
  - Extend the `[tests.quest-check]` manifest check (or `scripts/boundaries.test.ts`) to assert that every JS workspace member in `package.json` is excluded from **exactly one** of `test-packages` and `test-server-packages`, so adding a new package cannot silently run it twice or pull ClickHouse back into non-server tests.
  - Update any doc/test references that assume `@kixel-ai/quest-server` or `@kixel-ai/quest-e2e` live under `test-packages` (check `CONTRIBUTING.md`, `scripts/docs.test.ts`, and `packages/cli/test/`).
- **Verification:**
  - Run `just check` and `just test` (verifying `package-server`, `test-packages`, `test-server-packages`, and `volume.test.ts` all pass cleanly under the ClickHouse memory/pool caps, and `quest test --tier gate --all --json` / `--explain-key` confirm `test-packages` no longer hashes `devShells.server`).

## Related

- [Bound quest test worker fan-out by host concurrency and honor QUEST_WORKERS everywhere](/quest/m0/ci/bound-quest-test-workers.md) - complements ClickHouse caps by clamping `packages/server/test/run.ts` `--parallel` workers
