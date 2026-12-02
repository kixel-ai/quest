# [S] One-time backfill from R2 kixel-quest-raw into ClickHouse

## Goal

All historical session records, breakages, review runs, decision records, closed PRs, CI runs, benchmarks, and JUnit results stored in Cloudflare R2 (`kixel-quest-raw`) are imported once into ClickHouse with verified counts and totals, after which R2 raw-log writes stop and scheduled ClickHouse backups to Backblaze B2 become the durable archive.

Non-goals: keeping live dual-writes to R2, replaying retired hosted-forge entries, or migrating deleted transcript objects.

## Plan

Decided 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md): ✅ one-time backfill from R2 `kixel-quest-raw` into ClickHouse, then stop writing R2 logs (rejected: starting fresh without backfill; continuing R2 log writes).

- Write an idempotent backfill script in `packages/server` (or ClickHouse `s3()` SQL job) reading `log/posts/*.json` and `log/repository/*/*.json` from `kixel-quest-raw` over R2's S3 API.
- Skip retired negative-ID repository streams and `hosted-closed-pull` entries.
- Re-use the same normalizers as `packages/server` ingest so backfilled rows match live rows identically (deduplicated by natural keys so re-running the backfill is safe), stripping retired legacy decision fields (`outcome`, `disputes`) from pre-contract R2 decision entries before parsing.
- Stamp every backfilled row with an explicit monotonic `ingested_at` version strictly below live ingest's start time instead of letting ClickHouse default to `now64(3)` or using raw wall-clock append times (no server query reads `ingested_at` as a wall-clock time; it is purely the `ReplacingMergeTree(ingested_at)` version key). Specifically: stamp `kind: "rows"` seed objects at epoch `0` (`1970-01-01T00:00:00.000Z`, never the seed object's `entry.at` from `packages/web/src/raw.ts`), and map R2 append log entries in their monotonic `<stamp>` order onto epoch-anchored timestamps strictly below live ingest (for example `1970-01-01T00:00:00.001Z` plus monotonic rank/offset). That preserves R2 append ordering among imported versions while guaranteeing every live-ingested row (`now64(3)`) always takes precedence over every backfilled row, even if a delayed legacy R2 append arrived with a newer wall-clock timestamp than a live correction during cutover.
- Verify totals (session count, total API spend, merged PR count, breakage count, review run count, benchmark series count) against the current production D1/DO numbers before cutover, and record the parity check in the PR.

Tests: fixture tests replay sample R2 log objects (posts, closed PRs, runs, metrics archives, retired entries) into ClickHouse and assert exact row counts and idempotency on a second run; replay an original R2 session and review record both before and after a live-ingested correction (including a delayed legacy R2 append whose wall-clock timestamp is newer than the live correction) and repeat the import, verifying every ordering leaves the corrected live row intact; verify two R2 appends for the same key keep the newer R2 append when no live row exists; verify a `kind: "rows"` seed with a late `entry.at` never beats a log entry.

## Closes

- [#1217](https://github.com/kixel-ai/quest/issues/1217)
