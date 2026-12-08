# [S] Flatten cost dashboard ClickHouse views to cut cold read latency

## Goal

Cut ClickHouse query-planning time, cold read latency, and memory pressure for the `ui_quest_cost` and `ui_pr_cost` dashboard panels (currently ~1.2s cold load and ~1.5s `EXPLAIN` on an empty store) by flattening `v_pr_cost` and the cost `ui_*` views while keeping [kixel-ai/quest#1565](https://github.com/kixel-ai/quest/pull/1565)'s on-demand cached plain views and exact output schemas.

Non-goals: reintroducing minute-by-minute refreshable materialized views or changing the dashboard cache policy or panel totals/drill-downs.

## Plan

Decided 2026-12-07 (maintainer, `/quest-import` of [kixel-ai/quest#1566](https://github.com/kixel-ai/quest/issues/1566)): ✅ plan in `m1`.

Verified on `main`:

- `packages/server/migrations/0023_ui_views.sql:354-409` defines `ui_quest_cost` by referencing `v_pr_cost` twice (`UNION ALL` plus `LEFT JOIN v_pr_cost`) on top of `v_alias_lookup`, `v_repository_lookup`, `v_priced_sessions`, and `v_pulls`, and `ui_pr_cost` selects directly from `v_pr_cost`.
- `packages/server/migrations/0017_repository_identity.sql:641` defines `v_pr_cost` with nested views (`v_escaped_bugs`, repository/alias lookups, priced sessions) that expand into a deep ClickHouse analyzer tree even on an empty store.

Implementation notes:

- Measure baseline `EXPLAIN` time, cold execution time, and memory usage for `questCost`, `prCost`, `pulse`, and `models` via `packages/server/test/pages.ts` on both empty and populated stores before editing SQL.
- Add a forward ClickHouse migration under `packages/server/migrations/` that flattens `v_pr_cost`, `ui_quest_cost`, and `ui_pr_cost` (avoiding duplicate expansion of `v_pr_cost` inside `ui_quest_cost` and collapsing redundant nested repository/alias joins), or shares one intermediate read where filters and snapshots are identical without weakening cache scoping.
- Keep `packages/server`'s read-only query profile and single-flight cache intact.
- Verify exact parity of totals, completeness flags, drill-downs, repository rename/ID resolution, and time-window boundaries across `packages/server/test/schema.test.ts`, `packages/server/test/identity.test.ts`, and `packages/server/test/pages.ts`, and record before/after cold `EXPLAIN`, cold load, warm hit, and memory numbers in `## Validation`.

## Hosts

- linux - measuring and testing the views needs the dev shell's local ClickHouse server, which has no Windows build
- macos - as linux

## Closes

- [#1566](https://github.com/kixel-ai/quest/issues/1566)
