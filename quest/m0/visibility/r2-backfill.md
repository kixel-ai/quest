# [XS] Run the R2 kixel-quest-raw backfill into production ClickHouse

## Goal

All historical session records, breakages, review runs, decision records, heartbeats, closed PRs, CI runs, benchmarks, and JUnit results stored in Cloudflare R2 (`kixel-quest-raw`) are imported once into production ClickHouse, with totals checked against the legacy Worker's numbers, before [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md) stops its R2 writes. From then on, scheduled ClickHouse backups to Backblaze B2 are the durable archive.

Non-goals: keeping live dual-writes to R2, replaying retired hosted-forge entries, or migrating deleted transcript objects.

## Plan

Decided 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md): ✅ one-time backfill from R2 `kixel-quest-raw` into ClickHouse, then stop writing R2 logs (rejected: starting fresh without backfill; continuing R2 log writes).

`packages/server/src/backfill.ts` (`bun run backfill` in `packages/server`) holds the importer, with fixture tests. It replays every log through the same core parsers and `src/rows.ts` mappers as `/ingest/*`, and stamps each row's `ingested_at` with its R2 entry's time moved back a century. Breakages are merged across the whole posts log, so they take the pass's own time instead. A re-run therefore replaces each imported row, and every live post outranks it. A dry run over the whole bucket parsed every entry.

- Run it against production ClickHouse once the visibility server is deployed and the ingest senders post there. Do it again after the Worker stops writing, so the entries from the gap land too.
- Read the bucket with a read-only R2 API token scoped to `kixel-quest-raw` (`R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`) and connect as a ClickHouse user that may insert (`CLICKHOUSE_URL`, `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD`).
- Check parity before the production import. Mirror the bucket (`aws s3 sync s3://kixel-quest-raw/log/ <mirror>/log/`) at the same moment as a snapshot of the Worker's numbers (its pages, and D1 for what D1 still derives). Truncate each mirrored log at the key the snapshot's replay reached (D1's `raw_cursors` for what D1 derives, and each repository object's cursor for the rest), so both sides hold the same entries. Each repository's object replays the shared posts log to its own cursor, so compare its posted totals (sessions, breakages, reviews, decisions) per repository, against the posts log cut at that repository's cursor. Then import the mirror with `--dir` into a throwaway ClickHouse, and compare the totals it prints against that snapshot. Live ingestion never mixes into this comparison. Record the parity run in the PR: session count and API spend, merged PR count, breakage count, review run count, benchmark series count, and CI run count.

## Waiting

- Maintainer (action): store the S3 keys of the read-only R2 API token scoped to `kixel-quest-raw` (token "kixel-quest-raw read (r2-backfill)", minted 2026-12-01) in Bitwarden Secrets Manager as `kixel-quest-raw-r2-access-key-id` and `kixel-quest-raw-r2-secret-access-key`. Agents can't do it, because their `bws` machine account is read-only. Verify with `bws secret list | jq -r '.[].key' | grep kixel-quest-raw`.
- Host configuration: deploy production ClickHouse and the visibility server, per the [visibility epic](/quest/m0/visibility/README.md)'s Waiting item, so the backfill has a production target.
- Maintainer: How should the planned second import prove it captured the last legacy writes? [Issue 1238](https://github.com/kixel-ai/quest/issues/1238)
  - Repeat parity at the frozen cursor after writes drain (Recommended) - compares the idempotent final import against legacy totals at the same boundary, independently of live ClickHouse ingestion.
  - Rely on the initial parity comparison and final import exit code - less operational work but no count check at the final cursor.
