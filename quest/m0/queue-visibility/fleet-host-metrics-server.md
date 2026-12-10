# [M] Support 5-minute fleet host-metrics buckets in ClickHouse and Grafana

## Goal

Expand `POST /ingest/host-metrics`, ClickHouse's `host_metrics` schema and views, and Grafana's `Ops: Hosts & Waits` dashboard to accept and render 5-minute host rollups alongside existing 1-hour rollups, cutting live fleet visibility lag from 60 minutes to 5 minutes on the 1-day view while keeping 7-day and 30-day views hourly/daily with flat query cost.

Non-goals: changing the sender flush cadence in `packages/cli` (owned by [Flush 5-minute host rollups and classify quest-land cgroups](/quest/m0/queue-visibility/fleet-host-metrics-sender.md)) or splitting host metrics out of `quest records sender`.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan`):

- ✅ Extend the existing `POST /ingest/host-metrics` pipeline to support 5-minute rollup buckets so live incidents (CPU saturation, RAM spikes, PSI stalls, multi-TB disk writes) show up on `Ops: Hosts & Waits` within 5 minutes instead of waiting up to 60 minutes for a UTC hour boundary (rejected: keeping hourly cadence only; building a separate host-metrics daemon).
- Implementation guidance:
  - Expand `HostRollup` (`packages/core/src/core/host-metrics.ts`) to allow 5-minute buckets (`end - start <= 300_000` alongside existing 1-hour buckets, keeping existing senders valid under `server-skew`, with a clear `bucketSeconds` or `start`/`end` duration check and an `Unsent` test fixture until the sender rolls out).
  - ClickHouse migration (`packages/server/migrations/`): store 5-minute host rollups cleanly without doubling-up or breaking existing hourly rows (either a dedicated `host_metrics_5m` table with a 7-day TTL for 1-day resolution while `host_metrics` keeps hourly rollups, or a `bucket_seconds` key column with views that prefer 5-minute rows for `days = 1` and roll up to 1-hour / 1-day buckets for `days IN (7, 30)`). Keep `ui_host_overview`, `ui_host_saturation`, and `ui_host_workloads` flat and fast under `quest_grafana`'s memory/time bounds.
  - Update Grafana `Ops: Hosts & Waits` (`packages/server/dashboards/dashboards.ts` and `queries.ts`) so the 1-day window plots 5-minute fleet CPU, RAM, PSI, disk I/O, and per-workload (`ci`, `land`, `gated`, `nix`, `agents`, `other`) series across every host.

Tests: ClickHouse migration, ingest, `server-skew`, and Grafana dashboard query tests in `packages/server/test/` verifying mixed 5-minute and 1-hour senders never double-count in `ui_host_overview`, `ui_host_saturation`, or `ui_host_workloads`, and render cleanly as `quest_grafana`.
