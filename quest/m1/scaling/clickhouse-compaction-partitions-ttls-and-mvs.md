# [L] Compact quest_snapshots, partition hot ClickHouse tables with TTLs, and back ui_* views with Materialized Views

## Goal

Prevent `kixel.quest` ClickHouse queries from OOMing `quest_ro`'s 1 GB `max_memory_usage` hash-join cap or hitting `max_execution_time = 10` as repositories accumulate thousands of merges and millions of job/session rows, while bounding long-term raw table growth.

Non-goals: introducing a second database, removing `final = 1 CONST` from `quest_ro`, or changing dashboard UI layouts.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` scaling audit): ✅ replace quadratic full-tree `quest_snapshots` dumps with `quest_current` + `quest_changes` + daily milestone counts, partition hot tables monthly with 365-day TTLs on raw blobs/jobs, and keep `final = 1 CONST` on `quest_ro` while backing heavy `ui_*` / freshness views with refreshable Materialized Views (rejected: dropping `final = 1 CONST` from `quest_ro`; keeping `quest_snapshots`'s full-tree-per-push layout).

Implementation:

- **Compact quest history (`packages/server/migrations/`, `packages/server/src/shared/tree.ts`, `packages/server/migrations/views/{quests,sessions}.sql`)**:
  - Add three compact tables and backfill them from existing `quest_snapshots` in an automated migration, preserving `unresolved LowCardinality(String)` (`if(repository_id = 0, repository, '')`, matching `quest_snapshots` and `quest_trees`) in every primary key so legacy rows with `repository_id = 0` from different repositories never collide:
    1. `quest_current` (`ReplacingMergeTree(pushed_at)` keyed by `(repository_id, unresolved, path)` with a `deleted Bool` tombstone) holding only the latest state per quest, powering `v_quests` and current `v_milestones`.
    2. `quest_changes` (`ReplacingMergeTree(pushed_at)` partitioned by `toYYYYMM(pushed_at)` keyed by `(repository_id, unresolved, path, pushed_at, commit)`) recording only quests added, resized/edited, or deleted on each `main` push (1–5 rows per merge instead of 500–5,000), powering `v_sized_sessions` without scanning or hash-joining full snapshots.
    3. `quest_daily_counts` (`ReplacingMergeTree(pushed_at)` partitioned by `toYYYYMM(day)` keyed by `(repository_id, unresolved, milestone, day)`) recording milestone quest/ready/claimed counts per push, powering `v_burndown` and 7-day-ago `v_milestones`.
  - Update `packages/server/src/shared/tree.ts` to diff against the latest stored tree older than `pushed_at` (paired with per-repository `pushed_at`-ordered processing in the background tree-sync worker so retries never apply out of order; if an explicit out-of-order replay runs, recompute the next tree's delta as well) and write `quest_current`, `quest_changes`, and `quest_daily_counts` instead of dumping every open quest on every push. Keep/retire legacy `quest_snapshots` cleanly once backfilled and views cut over.
- **Monthly partitioning, typed columns, and 365-day TTLs (`packages/server/migrations/`, `packages/server/src/endpoints/records.ts`, `packages/server/src/health.ts`, `packages/server/migrations/views/models.sql`)**:
  - Migrate hot unpartitioned tables to monthly partitions (`PARTITION BY toYYYYMM(...)`) via safe create-backfill-`EXCHANGE TABLES` migrations: `sessions` (partitioned by `toYYYYMM(end)`), `workflow_jobs`, `workflow_runs`, `pulls`, `pull_events`, `review_runs`, `review_rounds`, `review_findings`, `holds`, and `queue_snapshots`.
  - Apply 365-day TTLs to high-volume raw tables (`workflow_jobs`, `workflow_runs`, `pull_events`, `host_gate_runs`, `host_observations`, `queue_snapshots`, `queue_events`, `ci_stages`) and a column-level 365-day TTL on `sessions.raw` (`raw String CODEC(ZSTD(3)) TTL end + toIntervalDay(365)`) so structured session metrics stay queryable indefinitely while multi-kilobyte JSON blobs expire.
  - Extract `routing.passed` (`fell Bool`) and per-model unpriced codes (`model_unpriced_codes Array(Tuple(model Nullable(String), codes Array(String)))` or an `unpriced_codes` field on `sessions.models`) into typed columns on `sessions` at ingest (backfilled from `raw` in the migration) so `ui_writer_pulls` and `unpricedModels` (`packages/server/src/health.ts`) never decompress `sessions.raw` across history. Leave `plan_advice` out — `/quest/m1/slim-quest/slim-host-metrics-and-sender.md` already drops it as unread.
- **Refreshable Materialized Views behind `ui_*` & `/api/health` (`packages/server/migrations/`, `packages/server/migrations/views/{health,spend,ci}.sql`)**:
  - Do **not** use insert-triggered `SummingMergeTree` MVs over replaced tables (`sessions`, `workflow_runs`, arrival counts), which would overcount whenever a session is resent with updated spend, a Claude resume snapshot collapses, or a workflow run changes status.
  - Use ClickHouse 26.x **Refreshable Materialized Views** (`REFRESH EVERY 1 MINUTE` / `5 MINUTE` with atomic replacement into backing tables) for `ui_ingestion_health`, `ui_spend`, and `workflowRedStreaks` so each view runs the exact deduplicated `v_sessions` / `v_sized_sessions` / monthly-partitioned query once per refresh interval instead of per dashboard request—never overcounting and keeping `quest_ro` comfortably under `max_execution_time = 10` and `max_memory_usage = 1 GB` while preserving `final = 1 CONST`. Where sub-minute freshness timestamps are needed, pair with an idempotent `maxState` `AggregatingMergeTree` MV over `observed_at` / `ingested_at` only.
- **Verification**:
  - Differential tests in `packages/server/test/` asserting identical query outputs on `v_quests`, `v_milestones`, `v_burndown`, `v_sized_sessions`, `ui_writer_pulls`, `ui_spend`, `unpricedModels`, `workflowRedStreaks`, and `ui_ingestion_health` before and after migration—explicitly including multi-repo `repository_id = 0` legacy backfill, multi-flush growing sessions, resumed Claude snapshots, and rerun workflows to prove zero overcounting—plus a synthetic high-volume benchmark test verifying `v_sized_sessions` and `ui_ingestion_health` stay well under 1 GB RAM and 10s under `quest_ro`.
  - Run `just check` and `just test`.

## Related

- [Buffer ClickHouse writes, deduplicate repository_names, cache pr-state push checks, and move webhook tree sync off-thread](/quest/m0/scaling/server-ingest-batching-and-auth-cache.md) - write-path buffering, per-repo `pushed_at`-ordered tree sync, and `repository_names` dedup
- [Cache /api/health, decouple CLI runaway signal, and bound dashboard fan-out](/quest/m0/scaling/cache-health-and-bound-dashboard-fanout.md) - read-path caching for health and dashboards
- [Match unattributed session branches server-side in ClickHouse and drop host updatedPulls()](/quest/m1/scaling/server-side-session-pull-attribution.md) - updates `v_sessions`
- [Contract the host-metrics wire to gate runs and admission waits once every sender has upgraded](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - drops `ui_writer_pulls`'s `plan_advice` and `advice_size`
