# [S] Surface ingestion freshness and host coverage health on Overview

## Goal

Add ClickHouse read-only views (`ui_ingestion_health`, `ui_host_coverage`) and a compact Ingestion & Coverage Health section on `/` (also queryable via `quest query`) showing per-host heartbeat freshness (flagging stale hosts), which telemetry streams each host is actively reporting (`sessions`, `reviews`, `decisions`, `host_metrics`, `quota`), spend attribution coverage (% of window spend attributed to a PR or quest vs. unclaimed, plus incomplete-cost session count), and latest timestamps/counts for `pulls`, `quest_trees`, `app_repositories` (admitted), `ci_runs`, `queue_events`, and `breakage_reports`.

Non-goals: sending Discord/email alerts from `packages/server` (host alerts stay in the host-configuration repository), modifying CLI opt-in defaults, or blocking this quest on every host opting into `host_metrics` or `decisions`.

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` closing visibility blind spots observed on `next.kixel.quest`, where one host supplied 100% of `sessions` while `decisions`, `host_metrics`, `pulls`, and `ci_runs` silently sat at `0`):

- ✅ Add an ingestion freshness and host-coverage health panel on `/` in `m0` so dead senders, missing opt-ins, or stalled webhooks/CI ingestion are immediately visible instead of masquerading as lower spend or zero bugs. Enabling the default-off `quest setup --host-metrics` and `quest setup --decisions` opt-ins across managed hosts is tracked separately in the host-configuration repository (non-blocking, since this panel specifically highlights hosts that have not enabled them yet).

Implementation guidance:

- **ClickHouse migration (`packages/server/migrations/`):**
  - Add plain read-only views (`ui_ingestion_health`, `ui_host_coverage`) following the existing `days` column convention (`ARRAY JOIN [1, 7, 30]`), queried directly by Grafana through the read-only `quest_grafana` ClickHouse datasource (with ClickHouse query cache, no refreshable materialized views):
    - `ui_ingestion_health`: one row per `(days, stream)` (`sessions`, `review_runs`, `decisions`, `host_metrics`, `pulls`, `quest_trees`, `ci_runs`, `queue_events`, `breakage_reports`, `app_repositories`) with latest timestamp and count in the window (or current admitted count for `app_repositories`). Keep spend attribution coverage (`attributed_spend`, `unclaimed_spend`, `attributed_pct`, `incomplete_sessions`) in its own query over `ui_spend` rather than repeating it on every stream row so `quest query` sums stay sound.
    - `ui_host_coverage`: one row per `(days, host)` across hosts seen in `heartbeats`, `sessions`, `review_runs`, `host_metrics`, or `quota_samples`, reporting latest heartbeat timestamp, stale flag (e.g., no heartbeat in >2 hours), session count, review count, `host_metrics` count, `quota_samples` count, and attributed decision count. Because `decisions` (`0002_quality.sql`) carries no `host` column (`ingest.ts` discards the sender), attribute decisions to hosts by joining `sessions` on `(harness, session)` and report unmatched decisions explicitly in a labeled `unknown` host row so opted-in hosts whose sessions are missing never silently read as zero.
- **Overview panels (`packages/server/dashboards/`):**
  - Render a compact health stat row near the top of the Overview Grafana dashboard (summarizing active vs. stale hosts, spend attribution % from `ui_spend`, and any zero-row core stream) with a host-coverage and stream-freshness table panel backed by the same `quest_ro` ClickHouse views.
  - Keep read latency bounded and reuse the existing `quest_ro` read-only ClickHouse datasource.

Tests: `packages/server/test/schema.test.ts` and the dashboard SQL validation suite seed multi-host telemetry (one active host with all streams, one host missing `decisions`/`host_metrics`, one stale host, an unmatched decision without a session row, and an empty stream) and verify `ui_ingestion_health`, `ui_host_coverage` (`unknown` row for unmatched decisions), attribution percentages, stale-host status flags, and generated Grafana panel SQL execution against `quest_ro`.

## Required

- [Replace packages/server custom UI with provisioned Grafana dashboards and JWT reverse proxy](/quest/m0/visibility/grafana-dashboards.md) - provides the typed Grafana dashboard generator and ClickHouse SQL validation harness
