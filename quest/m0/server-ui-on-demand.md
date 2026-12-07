# [M] Replace ui_* refreshable materialized views with on-demand cached queries

## Goal

Drop the unused `ui_hosts` and `ui_caches` materialized views and replace the remaining 29 `REFRESH EVERY 1 MINUTE` `ui_*` ClickHouse refreshable materialized views with on-demand queries plus short in-memory caching and in-flight request coalescing in `packages/server`, eliminating background ClickHouse refresh CPU and disk writes without degrading interactive dashboard reads or freshness indicators.

Non-goals: tuning ClickHouse's host-level `system.*_log` settings (owned by host configuration), changing raw ingest tables, or adding new dashboard panels.

## Plan

Decided 2026-12-07 (maintainer, `/quest-import` of [kixel-ai/quest#1515](https://github.com/kixel-ai/quest/issues/1515)): ✅ replace the 31 `REFRESH EVERY 1 MINUTE` `ui_*` refreshable materialized views with on-demand ClickHouse queries backed by short in-memory caching and in-flight request coalescing/batching in `packages/server`, and drop the dead `ui_hosts` and `ui_caches` views (rejected: keeping refreshable MVs with tiered `REFRESH EVERY` intervals). The dashboard is loaded infrequently, so continuous 1-minute background table swaps (~44,640 rebuilds/day, ~65% continuous CPU core) are pure waste.

Implementation notes:

- Add a forward ClickHouse migration dropping all 31 `ui_*` refreshable materialized views (`ui_hosts` from `0011_dashboard.sql:281` is already superseded by `ui_host_overview` and unreferenced in `packages/server/src/ui/panels.ts`; `ui_caches` from `0011_dashboard.sql:296` is registered in `panels.ts:470` but never rendered on any page; remove `panels.caches` and dead references alongside the drop).
- Convert the 29 active `ui_*` queries into plain ClickHouse views (`CREATE OR REPLACE VIEW`) or parameterized server-side query definitions in `packages/server/src/ui/panels.ts`, removing the `ORDER BY observed_ms WITH FILL` dummy-marker workaround that only existed to prove refreshable MV runs.
- Add an in-memory TTL cache with in-flight request coalescing (single-flight per panel/query key) in `packages/server/src/ui/app.ts` so concurrent page loads batch into one ClickHouse query per panel and return the cached snapshot's `observedAt` timestamp.
- Preserve consistent snapshot pagination for multi-page series (such as per-run benchmark charts over 1,000 points, `packages/server/src/ui/app.ts:183-197`): cache the full series snapshot (or key continuation pages to the exact cached snapshot marker) so every continuation page reads from the same cached snapshot, and return HTTP `409` if that snapshot has expired or been evicted rather than mixing pages across snapshots.
- Update `packages/server/src/ui/app.ts:158-202` (removing the `system.view_refreshes` join requirement), `packages/server/src/ui/dashboard.js:119` freshness copy, and `packages/server/test/fixture.ts:127-134` (`SYSTEM REFRESH VIEW` / `SYSTEM WAIT VIEW`).
- Measure before and after: record ClickHouse background refresh count/CPU/disk writes (zero background refreshes after migration) and verify interactive panel query latency, cold first render, cache coalescing under concurrent requests, and error handling without stale-silent failures.

## Closes

- [#1515](https://github.com/kixel-ai/quest/issues/1515)
