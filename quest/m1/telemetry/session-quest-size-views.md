# [S] Resolve unrouted quest-branch session sizes in ClickHouse views

## Goal

Per-size session spend views resolve unrouted quest-branch session sizes server-side in ClickHouse via `pulls` and `quest_snapshots` retroactively with no wire changes, keeping `sessions.size` strictly for coordinator-routed sizes so routing and experiment denominators stay clean.

## Plan

Decided 2026-12-17 (maintainer, `/quest-import` for [#2165](https://github.com/kixel-ai/quest/issues/2165)):

- ✅ Plan `[S]` server-side view resolution (rejected: Plan `[M]` CLI `questSize` wire field, Close).

Key verified invariants:

- `v_model_cells` (`packages/server/migrations/0050_reader.sql`) and `ui_models` (`0037_subscription_cost.sql`) already filter `model IS NOT NULL`, and `ui_writer_pulls` (`0060_experiments.sql`) already coalesces `coalesce(p.size, f.routed_size)`.
- Never write inferred quest size into `sessions.size` or `routed_size`: doing so would corrupt routing arm/model/effort evidence and `0060_experiments.sql` experiment denominators. Keep `sessions.size` strictly for coordinator-routed sizes, and expose inferred/effective quest size as a distinct view column/expression for per-size session spend reporting.

Implementation guidance:

- Add a ClickHouse migration (`packages/server/migrations/`) that resolves the quest size for unrouted sessions (`size IS NULL`) on a quest branch (`quest IS NOT NULL`) or linked to a single PR using `quest_snapshots` (matching repository and the snapshot at or before the session's `start`, so a later quest resize cannot retroactively rewrite historical session size) and `v_pulls` as fallback only where unambiguous; keep unknown or ambiguous matches `NULL`.
- Surface the resolved quest size in per-size session spend views/dashboards retroactively for existing unrouted sessions without changing CLI records or wire schemas, and keep `v_model_cells`, `ui_models`, and `0060_experiments.sql` routing/experiment denominators restricted to coordinator-routed sessions.
- **Tests (`packages/server/test/`):** cover a hand-started unrouted writer on a claimed quest branch resolving to the quest's size as of session start, a routed session staying unchanged, a quest resized later leaving earlier sessions' resolved size unchanged, unknown/ambiguous matches staying `NULL`, and `ui_writer_pulls` / experiment denominators excluding unrouted sessions from routing evidence.

## Closes

- [#2165](https://github.com/kixel-ai/quest/issues/2165)

## Related

- [Emit interactive role for ad-hoc CLI sessions](/quest/m1/telemetry/interactive-role-cli.md) - keeps ad-hoc non-quest sessions out of writer spend
