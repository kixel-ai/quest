# [M] Share one parent-managed ClickHouse daemon across server and e2e test workers

## Goal

Cut `packages/server` and `tests/e2e` ClickHouse startup and migration overhead from 16–22 separate `clickhouse-server` daemons per run to one parent-managed daemon with reusable isolated slot databases, reducing local workstation `packages/server` runtime (currently ~90 s p50) and CI server-suite wall time while keeping direct single-file `bun test <file>` runs self-contained.

`packages/server/test/clickhouse.ts:169-210` defines `sharedClickHouse` assuming multiple test files share one process, but `bun test --parallel=8` runs every test file in a separate worker process, so every server test file spawns its own `clickhouse-server` (`startMs ~361 ms` + `migrateMs ~881 ms` × 16 files = ~20 s CPU and ~2.4 GiB peak RSS contention) and `tests/e2e` spawns 6 more.

Non-goals: splitting individual slow test files (owned by [parallelize-slow-tests-and-lifecycle.md](/quest/m0/ci-speed/parallelize-slow-tests-and-lifecycle.md)), changing production ClickHouse schemas or migration SQL, or breaking direct `bun test packages/server/test/<file>.test.ts` invocations.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan`): ✅ share one parent-managed ClickHouse daemon across `packages/server` and non-DDL `tests/e2e` suites via isolated per-slot databases and readonly users (`TRUNCATE ALL TABLES` on slot reuse), keeping direct `bun test <file>` falling back to a private daemon (rejected: keeping per-file ClickHouse daemons with test splits only).

Implementation:

- **Parameterize `migrate()` (`packages/server/src/migrate.ts:91-125`):**
  - Add an optional options parameter to `migrate(admin, readonlyPassword, list?, options?)` supporting `{ database?: string; role?: string; readonlyUser?: string; createProfile?: boolean }`, defaulting to `DATABASE` (`"quest"`), `"quest_reader"`, `READONLY_USER` (`"quest_ro"`, `packages/server/src/migrate.ts:22`), and `createProfile = true` so production calls stay unchanged.
  - Validate custom SQL identifiers (`^[a-zA-Z_][a-zA-Z0-9_]*$`) before interpolating into DDL statements.
  - Handle qualified table references in baseline migrations without editing migration files (editing `0001_schema.sql` breaks production startup because `packages/server/src/migrate.ts:170-171` checksums applied migrations): `packages/server/migrations/0001_schema.sql:94` (`host_observations`) and `:96` (`pull_merge_queue`) contain `FROM quest.host_snapshots` and `FROM quest.pulls`. When `database !== DATABASE`, rewrite `FROM quest.` source qualifiers to `FROM ${database}.` strictly at execution time while keeping `schema_migrations.checksum` computed over the original unmodified migration bytes, so slot materialized views attach to the slot database even when no `quest` database exists (or when another `quest` database exists beside it).
- **Add a parent ClickHouse pool runner (`packages/server/test/run.ts`, wired in `packages/server/package.json:6` and `tests/e2e/package.json:6`):**
  - Start one `clickhouse-server` via `startClickHouse()`, create the shared `quest_reader` settings profile once with `max_execution_time = 0 CONST`, create a temporary slot-lease directory with `N` slots matching concurrency, export `QUEST_TEST_CLICKHOUSE_URL` and `QUEST_TEST_CLICKHOUSE_SLOTS`, spawn `bun test` with forwarded arguments, and guarantee `server.stop()` + temp cleanup in `finally` (and on `SIGINT`/`SIGTERM`).
- **Lease isolated slot databases in `sharedClickHouse` (`packages/server/test/clickhouse.ts:169-210`):**
  - When `QUEST_TEST_CLICKHOUSE_URL` is unset (e.g. a developer running `bun test packages/server/test/pages.test.ts` directly), preserve the existing private `startShared()` fallback unchanged.
  - When `QUEST_TEST_CLICKHOUSE_URL` is set, atomically lease a free slot `k` via a lock directory inside `QUEST_TEST_CLICKHOUSE_SLOTS` (released on process exit via `onProcessEnd`), creating and migrating `quest_slot_<k>` with `quest_reader_<k>` / `quest_ro_<k>` (`createProfile: false`) on first use of that slot, and running `TRUNCATE ALL TABLES FROM quest_slot_<k>` + `SYSTEM DROP QUERY CACHE` on subsequent reuse.
  - Audit all `packages/server/test/*.test.ts` and `tests/e2e/*.test.ts` tests: keep DDL/profile-mutating tests (`tests/e2e/schema.test.ts`, which asserts `max_execution_time = 10` and `migrate()` behavior, and any server startup/shutdown tests in `packages/server/test/clickhouse.test.ts`) on private `startClickHouse()` servers, and ensure shared-pool tests read `connections.db.database` instead of hardcoding `"quest"`.
- **Verification:**
  - Add a test proving migrating a non-default slot database on a server with no `quest` database succeeds, preserves `0001_schema.sql`'s checksum, and populates `quest_slot_<k>.host_observations` and `quest_slot_<k>.pull_merge_queue` from inserts into `quest_slot_<k>.host_snapshots` and `quest_slot_<k>.pulls`.
  - Verify `bun run --filter=@kixel-ai/quest-server test` spawns 1 shared ClickHouse daemon (not 16) and record before/after wall times for `packages/server` and `tests/e2e`.
  - Verify direct `bun test packages/server/test/pages.test.ts` (without the wrapper) still passes via private-daemon fallback.
  - Run `just check` and `just test`.

## Related

- [Split slow test files and parallelize lifecycle-check](/quest/m0/ci-speed/parallelize-slow-tests-and-lifecycle.md) - sibling test runtime quest
- [Prioritize queue gate, merge queue devShell entry, and enable remote task cache](/quest/m0/ci-speed/queue-and-task-cache.md) - enables remote caching of these test packages
