# [M] Clean up packages/server post-cutover and move sync-tree out of public CLI

## Goal

After `packages/web` retires, delete the one-time R2 backfill code (`packages/server/src/backfill.ts`, `archive.ts`, `test/backfill.test.ts` -- 3,034 LOC), move `quest sync-tree` out of the public `quest` CLI into `packages/server` (so `nix/package.nix` stops bundling `packages/server/src/shared` into the CLI), delete the unused `/ingest/transcripts` endpoint, drop dead ClickHouse tables (`otel_spans`, superseded `breakages`, and unused `transcripts`), and consolidate the 29 ClickHouse migrations (4,777 LOC) into clean table DDL plus an idempotent `views.sql` (`CREATE OR REPLACE VIEW`) that starts cleanly on both fresh and already-migrated ClickHouse databases.

Non-goals: removing the legacy Worker's transcript upload (`packages/cli/src/transcripts.ts`, owned by [cli-cutover-off-forge.md](/quest/m0/visibility/cli-cutover-off-forge.md)) or changing `packages/cache`.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` feature audit): ✅ clean up `packages/server` post-cutover (delete `backfill`, squash view migrations, move `sync-tree` out of public CLI, drop dead tables) and keep ClickHouse transcript uploads (rejected: dropping ClickHouse transcript uploads). **Superseded 2026-12-13 (maintainer, [decision](https://github.com/kixel-ai/quest/pull/1896#issuecomment-7677253967)):** ✅ drop automatic transcript upload, so delete the unused ingest endpoint and `transcripts` table here (rejected: keeping them for a future uploader).

- Delete `packages/server/src/backfill.ts` (1,269 LOC), `packages/server/src/archive.ts` (181 LOC), `packages/server/test/backfill.test.ts` (1,584 LOC), and the `kixel-quest-backfill` binary entry in `nix/server.nix` once the final R2 freeze import in [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md) is complete.
- Move `quest sync-tree` out of `packages/cli/src/main.ts` into a subcommand or binary in `packages/server` (`nix/server.nix`), and remove `packages/server/src/shared` from `nix/package.nix` and `quest.toml`'s CLI test input paths.
- Drop dead ClickHouse tables `otel_spans` (never written or read), superseded `breakages` (replaced by `breakage_reports`), and `transcripts` (`0033_transcripts.sql`; no sender posts to it).
- Delete the unused `/ingest/transcripts` endpoint from [kixel-ai/quest#1740](https://github.com/kixel-ai/quest/pull/1740): `INGEST.transcripts`, `packages/core/src/core/transcript.ts` and its re-exports, the `transcripts` entries in `packages/server/src/ingest.ts`, `wire.ts` and `rows.ts`, the table's row in the dashboard's counts query (`packages/server/dashboards/pages.ts`), the root `README.md` section on the table, and their tests in `packages/server/test/ingest.test.ts`, `e2e.test.ts` and `wire.ts`.
- Separate ClickHouse table migrations from views: replace repeated multi-migration view redefinitions across the 29 SQL files (`4,777 LOC`) with minimal idempotent table DDL migrations plus one idempotent `packages/server/migrations/views.sql` applied on startup via `CREATE OR REPLACE VIEW`. Update `packages/server/src/migrate.ts` (and `test/server-migrations.test.ts`) to reconcile the deployed database's `schema_migrations` ledger (all table DDL statements are already idempotent, so handle the pre-squash ledger version/checksum transition cleanly without failing startup on the deployed database).
- Verification: `just check`, `just test`, and `nix build --no-link .#checks.x86_64-linux.server` (or host system check) pass.

## Required

- [Retire legacy Cloudflare Worker monolith](/quest/m0/visibility/retire-cf-worker.md) - completes the final R2 freeze backfill before deleting `backfill.ts`
