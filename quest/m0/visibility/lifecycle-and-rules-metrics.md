# [M] Add PR wall-clock waterfall, tiebreaker false-dismissal, and rulesVersion delta views

## Goal

Add ClickHouse read-only views and dashboard visualizations (on `/routing`, `/quality`, and `/pr/:owner/:repo/:number`, all queryable via `quest query`) measuring three high-signal factory metrics using data ClickHouse already ingests:

1. **PR wall-clock lifecycle waterfall (`ui_pr_lifecycle`):** per-PR and aggregated median/p90 duration breakdown across `claimed → opened → review → iterate → human decision wait → merge queue → merged`.
2. **Tiebreaker false-dismissal linkage (`ui_tiebreaker_escapes`):** joins Round 2+ tiebreaker dismissals from `review_runs.disputes` against `v_escaped_bugs` on the same culprit PR (noting path overlap when findings and culprits carry paths), surfacing escape rates by raising seat, peer model, and tiebreaker model.
3. **`rules_version` before/after deltas (`ui_rules_deltas`):** compares merged PRs, 7-day escape rate, review rounds/PR, finding refutation rate, and mean spend/PR across `rules_version` values so regressions from instruction or skill updates stand out immediately.

Non-goals: CLI wire-format or sender changes (all underlying columns already exist in ClickHouse); session waste counters for context compactions or test-failure loops (explicitly excluded during 2026-12-07 `/quest-plan`); or automated eval/replay harnesses.

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` closing visibility and stats gaps in `packages/server`):

- ✅ Include PR wall-clock lifecycle waterfall, tiebreaker false-dismissal linkage, and `rules_version` before/after deltas in `m0` (rejected: adding session waste counters for compactions and test-failure loops in this plan).

Implementation guidance:

- **ClickHouse migration (`packages/server/migrations/`):**
  - `ui_pr_lifecycle`: derive stage durations per merged (and open) PR from `pulls` (`opened_at`, `merged_at`), `pull_events` (opened/ready/review events), `sessions` (earliest claimed/implementing session `start`, `role` durations, `person_wait_ms`, `merge_queue_wait_ms`), `review_runs` (`ingested_at`), `decisions` (`answer_ms`), and `queue_events` (enqueue → testing → landed timestamps). Keep overlapping waits explicit and report unknown/unobserved stages as null rather than zero.
  - `ui_tiebreaker_escapes`: parse `review_runs.disputes` JSON entries whose tiebreaker ruling dismissed a finding, join to `v_escaped_bugs` by `(repository, culprit)` (preserving repository ID resolution via `v_repository_lookup`), and expose both per-PR drill-down rows (culprit PR, dismissed finding summary/file, raising/peer/tiebreaker models, later fix PR & finder) and per-model summary counts with 7-day maturity denominators.
  - `ui_rules_deltas`: aggregate by `rules_version` (excluding `'unknown'` into a labeled row, never dropping it) across `v_priced_sessions`, `review_runs`/`review_rounds`/`v_finding_outcomes`, and `v_escaped_bugs`, reporting PR counts, 7-day mature merges & escapes, rounds/PR, settled refutation %, and mean spend/PR with completeness flags.
  - Follow `packages/server`'s plain cached view architecture (no refreshable materialized views; keep `EXPLAIN` and cold-query complexity flat to avoid the deep view nesting tracked in [server-cost-view-latency.md](/quest/m1/server-cost-view-latency.md)).
- **Dashboard panels (`packages/server/src/ui/`):**
  - Render a stacked horizontal ECharts lifecycle waterfall on `/pr/:owner/:repo/:number` and an aggregated median/p90 lifecycle breakdown chart + table on `/routing`.
  - Render the tiebreaker false-dismissal table and `rules_version` before/after comparison table/chart on `/quality` (and cross-link `rules_version` on `/routing`), each with `"Query in CLI"`.

Tests: `packages/server/test/schema.test.ts` and `packages/server/test/ui.test.ts` seed PRs with multi-stage timestamps, tiebreaker-dismissed findings that later escaped vs. stayed clean, and PRs across two `rules_version` strings, verifying exact duration splits, repository-rename-safe culprit joins, refutation/escape rates, and rendered panel endpoints.

## Required

- [Add ClickHouse filter dropdowns, /ops sub-tabs, and PR detail drill-down](/quest/m0/visibility/ui-navigation-and-pr-view.md) - mounts the per-PR waterfall on `/pr/:owner/:repo/:number` and uses the shared ECharts + navigation shell

## Related

- [Dispute ruling telemetry](/quest/m0/telemetry/dispute-rulings.md) - CLI `quest usage` dispute win-rate readout
- [Cross-host score-progress stall detection and verdict invariant](/quest/m0/advise-stop-sender.md) - populates `review_runs.disputes` and `rules_version` from live runs
