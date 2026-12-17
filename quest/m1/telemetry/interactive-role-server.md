# [XS] Accept interactive role in core, server ingest, and dashboards

## Goal

Accept `interactive` as a session and decision `Role` in `@kixel-ai/quest-core`, `packages/server` ingest, and ClickHouse/dashboard views so writer-spend views exclude `interactive` while total spend retains it, without emitting `interactive` from `packages/cli` yet.

## Plan

Decided 2026-12-17 (maintainer, `/quest-import` for [#2166](https://github.com/kixel-ai/quest/issues/2166)):

- ✅ Plan `[S]` expand-before-contract (`interactive` role; PR-less `quest/` branches stay `implementing`) (rejected: `interactive` until PR opens, Close).

Expand step (server/core/dashboard first so `server-skew` passes across mixed CLI/server versions):

- Add `"interactive"` to `ROLES` in `packages/core/src/core/record.ts`.
- Update exhaustive role tables that type-check against `Role` (`BRANCH_BOUND` in `packages/cli/src/decisions.ts` with `interactive: false`), and manually append `"interactive"` to `ROLES: readonly string[]` in `packages/web/src/trends.tsx` if still present (not type-checked against `Role`).
- List `"records.role=interactive"` under `Unemitted.records` and `"decisions.actor.role=interactive"` under `Unemitted.decisions` in `packages/server/test/wire.ts` while CLI emission waits for server rollout.
- Audit ClickHouse views and `packages/server/dashboards/` (`ui_spend`, `ui_writer_pulls`, `v_model_cells`, `ui_models`, `v_pr_cost`, `packages/server/src/health.ts`) to confirm `interactive` stays included in total spend (`ui_spend`) and excluded from writer-spend and writer-cohort views (`role IN ('implementing', 'iterating')`).
- Add ingest and view tests in `packages/server/test/` exercising `role: "interactive"` records and decisions alongside older records, and verify `server-skew` passes.

## Related

- [Verify interactive role deploy on kixel.quest](/quest/m1/telemetry/interactive-role-rollout.md) - deploy gate before CLI emits `interactive`
- [Emit interactive role for ad-hoc CLI sessions](/quest/m1/telemetry/interactive-role-cli.md) - CLI classification step closing [#2166](https://github.com/kixel-ai/quest/issues/2166)
- [#2166](https://github.com/kixel-ai/quest/issues/2166) - tracked issue (closed by the final CLI quest)
