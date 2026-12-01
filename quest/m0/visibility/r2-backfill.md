# [S] One-time backfill from R2 kixel-quest-raw into ClickHouse

## Goal

All historical session records, breakages, review runs, decision records, closed PRs, CI runs, benchmarks, and JUnit results stored in Cloudflare R2 (`kixel-quest-raw`) are imported once into ClickHouse with verified counts and totals, after which R2 raw-log writes stop and scheduled ClickHouse backups to Backblaze B2 become the durable archive.

Non-goals: keeping live dual-writes to R2, replaying retired hosted-forge entries, or migrating deleted transcript objects.

## Plan

Decided 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md): ✅ one-time backfill from R2 `kixel-quest-raw` into ClickHouse, then stop writing R2 logs (rejected: starting fresh without backfill; continuing R2 log writes).

- Write an idempotent backfill script in `packages/server` (or ClickHouse `s3()` SQL job) reading `log/posts/*.json` and `log/repository/*/*.json` from `kixel-quest-raw` over R2's S3 API.
- Skip retired negative-ID repository streams and `hosted-closed-pull` entries.
- Re-use the same normalizers as `packages/server` ingest so backfilled rows match live rows identically (deduplicated by natural keys so re-running the backfill is safe), stripping retired legacy decision fields (`outcome`, `disputes`) from pre-contract R2 decision entries before parsing.
- Verify totals (session count, total API spend, merged PR count, breakage count, review run count, benchmark series count) against the current production D1/DO numbers before cutover, and record the parity check in the PR.

Tests: fixture tests replay sample R2 log objects (posts, closed PRs, runs, metrics archives, retired entries) into ClickHouse and assert exact row counts and idempotency on a second run.

## Required

- [ClickHouse schema and views](/quest/m0/visibility/schema.md) - target ClickHouse tables
