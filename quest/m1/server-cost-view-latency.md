# [S] Flatten cost dashboard ClickHouse views to cut cold read latency

## Goal

Cut ClickHouse query-planning time, cold read latency, and memory pressure for the `ui_quest_cost` and `ui_pr_cost` views (currently ~1.2s cold load and ~1.5s `EXPLAIN` on an empty store) by flattening `v_pr_cost` and the cost `ui_*` views while preserving plain read-only views (queried via Grafana's `quest_grafana` ClickHouse query cache and CLI `quest_ro`) and exact output schemas.

Non-goals: reintroducing minute-by-minute refreshable materialized views or changing the ClickHouse query-cache TTL or view output totals/drill-downs.

## Plan

Decided 2026-12-07 (maintainer, `/quest-import` of [kixel-ai/quest#1566](https://github.com/kixel-ai/quest/issues/1566)): ✅ plan in `m1`.

Verified on `main`:

- `packages/server/migrations/0023_ui_views.sql:354-409` defines `ui_quest_cost` by referencing `v_pr_cost` twice (`UNION ALL` plus `LEFT JOIN v_pr_cost`) on top of `v_alias_lookup`, `v_repository_lookup`, `v_priced_sessions`, and `v_pulls`, and `ui_pr_cost` selects directly from `v_pr_cost`.
- `packages/server/migrations/0017_repository_identity.sql:641` defines `v_pr_cost` with nested views (`v_escaped_bugs`, repository/alias lookups, priced sessions) that expand into a deep ClickHouse analyzer tree even on an empty store.

Implementation notes:

- Measure baseline `EXPLAIN` time, cold execution time, warm ClickHouse query-cache hit time, and memory usage for the Grafana Cost & Routing and Overview panel SQL (`ui_quest_cost`, `ui_pr_cost`, `ui_spend`, `ui_models`) via `quest_grafana` / `quest_ro` on both empty and populated stores before editing SQL.
- Add a forward ClickHouse migration under `packages/server/migrations/` that flattens `v_pr_cost`, `ui_quest_cost`, and `ui_pr_cost` (avoiding duplicate expansion of `v_pr_cost` inside `ui_quest_cost` and collapsing redundant nested repository/alias joins).
- Keep `packages/server`'s read-only ClickHouse profiles (`quest_ro` and `quest_grafana` with `use_query_cache`) intact.
- Verify exact parity of totals, completeness flags, drill-downs, repository rename/ID resolution, and time-window boundaries across `packages/server/test/schema.test.ts`, `packages/server/test/identity.test.ts`, and the dashboard SQL validation suite, and record before/after cold `EXPLAIN`, cold load, warm cache hit, and memory numbers in `## Validation`.

## Hosts

- linux - measuring and testing the views needs the dev shell's local ClickHouse server, which has no Windows build
- macos - as linux

## Closes

- [#1566](https://github.com/kixel-ai/quest/issues/1566)
