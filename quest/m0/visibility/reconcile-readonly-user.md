# [S] Reconcile quest_ro ClickHouse access entities on every server startup

## Goal

Make `packages/server` own and idempotently reconcile its ClickHouse read-only settings profile (`quest_reader`), role (`quest_reader`), `SELECT ON quest.*` grant, and user (`quest_ro` with its password hash and default role) on every startup in `migrate()`, so a database-only `BACKUP DATABASE quest` restore onto a fresh ClickHouse starts cleanly without manual `SHOW ACCESS` replay and any drifted access settings are corrected without broadening access.

Non-goals: editing applied migration files (`0007_readonly.sql`, `0023_ui_views.sql`) or altering their `schema_migrations` checksums, or recreating retired accounts such as `quest_grafana` (rollback to an older server binary requires a matching binary-and-database pair because `migrate()` rejects unknown newer migration versions).

## Plan

- **Separate reader bootstrap from one-time schema migrations (`packages/server/src/migrate.ts`):**
  - Make startup reconciliation in `migrate.ts` the sole authoritative owner of `quest_reader` and `quest_ro` going forward (future changes to the reader profile, role, or grants go in `migrate.ts`, never in new SQL migrations). Keep `schema_migrations` verification and pending migration execution untouched (preserving every applied migration's checksum).
  - After applying pending migrations, replace the bare `ALTER USER quest_ro IDENTIFIED WITH sha256_hash BY '${hash}'` at the end of `migrate()` with an idempotent reconciliation sequence that enforces the exact current reader definition (matching `0007_readonly.sql` + `0023_ui_views.sql`):
    1. `CREATE SETTINGS PROFILE OR REPLACE quest_reader SETTINGS readonly = 1 CONST, max_execution_time = 10 CONST, max_memory_usage = 1000000000 CONST, max_result_rows = 100000 CONST, max_result_bytes = 67108864 CONST, result_overflow_mode = 'throw' CONST, final = 1 CONST, join_algorithm = 'hash' CONST`
    2. `CREATE ROLE OR REPLACE quest_reader`
    3. `GRANT SELECT ON quest.* TO quest_reader`
    4. `CREATE USER OR REPLACE quest_ro IDENTIFIED WITH sha256_hash BY '${hash}' DEFAULT DATABASE quest SETTINGS PROFILE quest_reader`
    5. `GRANT quest_reader TO quest_ro`
    6. `ALTER USER quest_ro DEFAULT ROLE quest_reader`
  - Using `CREATE ... OR REPLACE` both recreates missing access entities after a database-only restore (where `schema_migrations` already marks `0007` and `0023` applied) and resets drifted settings or accidentally broadened grants back to read-only `SELECT ON quest.*` on every restart, while keeping the password out of ClickHouse's query log via the SHA-256 hash.
- **Verification:** add integration tests against real ClickHouse in `packages/server/test/schema.test.ts` (or `clickhouse.test.ts`):
  - run `migrate()` on a fresh ClickHouse, then simulate a database-only restore by dropping `quest_ro`, `quest_reader` role, and `quest_reader` settings profile while keeping `quest` tables and `schema_migrations` intact;
  - run `migrate()` twice in a row (rehearsing two restarts) and verify both succeed with zero migrations re-applied and unchanged `schema_migrations` checksums;
  - connect as `quest_ro` and verify a `SELECT` against `quest.*` succeeds while a write (`INSERT` / `CREATE TABLE`) is denied;
  - verify that a drifted broader grant (e.g. `GRANT INSERT ON quest.* TO quest_reader`) or altered settings profile is corrected by `migrate()` on restart;
  - `just check` and `just test` pass.

## Closes

- [#1946](https://github.com/kixel-ai/quest/issues/1946)
