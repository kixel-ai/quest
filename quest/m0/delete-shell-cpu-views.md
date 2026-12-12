# [XS] Delete dead Shell CPU and Shell exits dashboard panels and views

## Goal

Drop the broken `Shell group CPU` (`ui_shell_cpu`, `v_shell_cpu`, `v_shell_groups`) and `Shell exits` (`ui_shell_exits`) ClickHouse views and their `Ops: Hosts & Waits` Grafana panels ahead of `/quest/m1/slim-quest/slim-host-metrics-and-sender.md`'s 2027-01-11 wire contraction, eliminating the production ClickHouse 26.8 HTTP 400 (`AMBIGUOUS_COLUMN_NAME`, code 352) failure on `ui_shell_cpu`.

Non-goals: writing a ClickHouse 26.8 migration to keep a dead 30-day view alive, removing `sessions.shell_groups` or the `shell` wire field before `slim-host-metrics-and-sender.md` contracts the wire, or moving dashboards off Grafana (declarative Grafana remains settled per `quest/README.md`).

## Plan

Decided 2026-12-12 (maintainer, `/quest-import` of `#1918`): ✅ delete the dead Shell CPU and Shell exits panels and views early rather than migrating `ui_shell_cpu` for ClickHouse 26.8 (rejected: adding a forward constant-window `UNION ALL` migration; waiting until ClickHouse 26.10 or `2027-01-11`). PR `#1824` already deleted CLI shell-call sampling (new sessions send `shell: null`), and `slim-host-metrics-and-sender.md` already scheduled both views for deletion.

Implementation (`packages/server/migrations/`, `packages/server/dashboards/`, `packages/server/test/`):
1. Add a forward ClickHouse migration dropping `ui_shell_cpu`, `v_shell_cpu`, `v_shell_groups`, and `ui_shell_exits` (`DROP VIEW IF EXISTS ...`); do not edit already-deployed migrations `0015_host_metrics.sql` or `0023_ui_views.sql`.
2. Remove the `shellCpu` and `shellExits` queries and panels from `packages/server/dashboards/queries.ts` and `packages/server/dashboards/dashboards.ts`.
3. Keep `sessions.shell_groups` storage and the wire-level `shell` parser intact so `server-skew` passes across mixed client versions until `slim-host-metrics-and-sender.md` contracts the wire.
4. Update `packages/server/test/ui.test.ts` and `packages/server/test/pages.test.ts` to drop expectations on the removed views/panels while keeping full panel coverage on `Ops: Hosts & Waits`.
5. Verification: `just check`, `just test`, and `server-skew` pass cleanly.

## Closes

- [#1918](https://github.com/kixel-ai/quest/issues/1918)

## Related

- [Contract the host-metrics wire to gate runs and cache savings once every sender has upgraded](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - originally scheduled removing `v_shell_cpu` and `ui_shell_exits` on `2027-01-11`
