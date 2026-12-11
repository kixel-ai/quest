# [M] Clean up packages/server post-cutover and move sync-tree out of public CLI

## Goal

After `packages/web` retires, delete the one-time R2 backfill code (`packages/server/src/backfill.ts`, `archive.ts`, `test/backfill.test.ts` -- 3,034 LOC), move `quest sync-tree` out of the public `quest` CLI into `packages/server` (so `nix/package.nix` stops bundling `packages/server/src/shared` and `packages/cache/src/shared` into the CLI), drop dead ClickHouse tables (`otel_spans` and superseded `breakages`), and consolidate the 29 ClickHouse migrations (4,777 LOC) into clean table DDL plus an idempotent `views.sql` (`CREATE OR REPLACE VIEW`) that starts cleanly on both fresh and already-migrated ClickHouse databases.

Non-goals: removing ClickHouse transcript uploads ([kixel-ai/quest#1740](https://github.com/kixel-ai/quest/pull/1740) and [transcript-upload.md](/quest/m1/transcript-upload.md)) or changing `packages/cache`.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` feature audit): ✅ clean up `packages/server` post-cutover (delete `backfill`, squash view migrations, move `sync-tree` out of public CLI, drop dead tables) and keep ClickHouse transcript uploads (rejected: dropping ClickHouse transcript uploads).

- Delete `packages/server/src/backfill.ts` (1,269 LOC), `packages/server/src/archive.ts` (181 LOC), `packages/server/test/backfill.test.ts` (1,584 LOC), and the `kixel-quest-backfill` binary entry in `nix/server.nix` once the final R2 freeze import in [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md) is complete.
- Move `quest sync-tree` out of `packages/cli/src/main.ts` into a subcommand or binary in `packages/server` (`nix/server.nix`), and remove `packages/server/src/shared` and `packages/cache/src/shared` from `nix/package.nix` and `quest.toml`'s CLI test input paths.
- Drop dead ClickHouse tables `otel_spans` (never written or read) and superseded `breakages` (replaced by `breakage_reports`).
- Separate ClickHouse table migrations from views: replace repeated multi-migration view redefinitions across the 29 SQL files (`4,777 LOC`) with minimal idempotent table DDL migrations plus one idempotent `packages/server/migrations/views.sql` applied on startup via `CREATE OR REPLACE VIEW`. Update `packages/server/src/migrate.ts` (and `test/server-migrations.test.ts`) to reconcile the deployed database's `schema_migrations` ledger (all table DDL statements are already idempotent, so handle the pre-squash ledger version/checksum transition cleanly without failing startup on the deployed database).
- Verification: `just check`, `just test`, and `nix build --no-link .#checks.x86_64-linux.server` (or host system check) pass.

## Required

- [Retire legacy Cloudflare Worker monolith](/quest/m0/visibility/retire-cf-worker.md) - completes the final R2 freeze backfill before deleting `backfill.ts`
