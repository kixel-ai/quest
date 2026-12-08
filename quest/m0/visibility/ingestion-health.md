# [S] Surface ingestion freshness and host coverage health on Overview

## Goal

Add ClickHouse read-only views (`ui_ingestion_health`, `ui_host_coverage`) and a compact Ingestion & Coverage Health section on `/` (also queryable via `quest query`) showing per-host heartbeat freshness (flagging stale hosts), which telemetry streams each host is actively reporting (`sessions`, `reviews`, `decisions`, `host_metrics`, `quota`), spend attribution coverage (% of window spend attributed to a PR or quest vs. unclaimed, plus incomplete-cost session count), and latest timestamps/counts for `pulls`, `quest_trees`, `app_repositories` (admitted), `ci_runs`, `queue_events`, and `breakage_reports`.

Non-goals: sending Discord/email alerts from `packages/server` (host alerts stay in the host-configuration repository), modifying CLI opt-in defaults, or blocking this quest on every host opting into `host_metrics` or `decisions`.

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` closing visibility blind spots observed on `next.kixel.quest`, where one host supplied 100% of `sessions` while `decisions`, `host_metrics`, `pulls`, and `ci_runs` silently sat at `0`):

- ✅ Add an ingestion freshness and host-coverage health panel on `/` in `m0` so dead senders, missing opt-ins, or stalled webhooks/CI ingestion are immediately visible instead of masquerading as lower spend or zero bugs. Enabling the default-off `quest setup --host-metrics` and `quest setup --decisions` opt-ins across managed hosts is tracked separately in the host-configuration repository (non-blocking, since this panel specifically highlights hosts that have not enabled them yet).

Implementation guidance:

- **ClickHouse migration (`packages/server/migrations/`):**
  - Add plain read-only views (`ui_ingestion_health`, `ui_host_coverage`) queried through the existing dashboard cache (`packages/server/src/ui/cache.ts`, no refreshable materialized views):
    - `ui_ingestion_health`: one row per stream (`sessions`, `review_runs`, `decisions`, `host_metrics`, `pulls`, `quest_trees`, `ci_runs`, `queue_events`, `breakage_reports`, `app_repositories`) with latest timestamp, count in the active window (or current admitted count for `app_repositories`), and overall spend attribution share (`attributed_spend`, `unclaimed_spend`, `attributed_pct`, `incomplete_sessions`).
    - `ui_host_coverage`: one row per distinct host seen in `heartbeats`, `sessions`, `review_runs`, `host_metrics`, `decisions`, or `quota_samples` within the window (or last 30 days for known hosts), reporting latest heartbeat timestamp, stale flag (e.g., no heartbeat in >2 hours), session count, review count, `decisions` count, `host_metrics` count, and `quota_samples` count.
- **Overview panel (`packages/server/src/ui/`):**
  - Render a compact health strip near the top of `/` (summarizing active vs. stale hosts, spend attribution %, and any zero-row core stream) with an expandable host-coverage and stream-freshness table + `"Query in CLI"` command.
  - Keep read latency bounded and reuse the existing `quest_ro` read-only grant and single-flight cache.

Tests: `packages/server/test/schema.test.ts` and `packages/server/test/ui.test.ts` seed multi-host telemetry (one active host with all streams, one host missing `decisions`/`host_metrics`, one stale host, and an empty stream) and verify `ui_ingestion_health`, `ui_host_coverage`, attribution percentages, and stale-host status flags.

## Required

- [Redesign packages/server UI with Quest theme, ECharts, and Bun-bundled client](/quest/m0/visibility/ui-design-system.md) - renders the health strip and status pills in the redesigned Overview layout
