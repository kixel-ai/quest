# [M] Add PR wall-clock waterfall, post-dismissal escape, and rulesVersion delta views

## Goal

Add ClickHouse read-only views and provisioned Grafana panels (on the Cost & Routing, Bugs & Follow-ups, and PR Detail dashboards, all queryable via `quest query`) measuring three high-signal factory metrics using data ClickHouse already ingests:

1. **PR wall-clock lifecycle waterfall (`ui_pr_lifecycle`):** per-PR and aggregated median/p90 duration breakdown across `claimed → opened → review → iterate → human decision wait → merge queue → merged`.
2. **PR escapes after a tiebreaker dismissal (`ui_tiebreaker_escapes`):** joins Round 2+ tiebreaker dismissals from `review_runs.disputes` against `v_escaped_bugs` on the same culprit PR, presenting matches as inspection candidates (since `v_escaped_bugs` has no affected path or finding ID to prove causality) grouped by raising seat, peer model, and tiebreaker model.
3. **Quest-build (`rules_version`) comparison (`ui_rules_deltas`):** compares merged PRs, 7-day escape rate, review rounds/PR, finding refutation rate, and mean spend/PR across Quest build versions (`rules_version`) so regressions across Quest releases stand out immediately.

Non-goals: CLI wire-format or sender changes (all underlying columns already exist in ClickHouse); proving per-file causality between a dismissed finding and an escape without `v_escaped_bugs` path metadata; tracking repo-local `AGENTS.md`/`REVIEW.md` edits within the same Quest build; session waste counters for context compactions or test-failure loops (explicitly excluded during 2026-12-07 `/quest-plan`); or automated eval/replay harnesses.

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` closing visibility and stats gaps in `packages/server`):

- ✅ Include PR wall-clock lifecycle waterfall, post-dismissal PR escape tracking, and Quest-build `rules_version` deltas in `m0` (rejected: adding session waste counters for compactions and test-failure loops in this plan).

Implementation guidance:

- **ClickHouse migration (`packages/server/migrations/`):**
  - `ui_pr_lifecycle`: derive stage durations per merged (and open) PR from `pulls` (`opened_at`, `merged_at`), `pull_events` (opened/ready/review event times), `sessions` (earliest claimed/implementing session `start`, reviewer session `start`/`end` joined via `review_rounds.(harness, session)`, `role` durations, `person_wait_ms`, `merge_queue_wait_ms`), `decisions` (`answer_ms`), and `queue_events` (enqueue → testing → landed timestamps). Never use `review_runs.ingested_at` (R2 backfill shifts it back 100 years and resends overwrite it); leave the review stage null when neither a reviewer session timestamp nor a review event time is available. Keep overlapping waits explicit and report unknown/unobserved stages as null rather than zero.
  - `ui_tiebreaker_escapes`: parse `review_runs.disputes` JSON entries whose tiebreaker ruling dismissed a finding, join to `v_escaped_bugs` by `(repository, culprit)` (preserving repository ID resolution via `v_repository_lookup`), and expose both per-PR inspection-candidate rows (culprit PR, dismissed finding summary and `path` from `review_findings` for manual comparison, raising/peer/tiebreaker models, later fix PR & finder) and per-model summary counts with 7-day maturity denominators. Label the panel `"PR escapes after a dismissal"` (never claiming every match is a proven false dismissal). Note: live `review_runs.disputes` rows populate once [advise-stop-sender.md](/quest/m0/advise-stop-sender.md) ships, so this view is verified here with seeded ClickHouse tests and may render empty in production until that sender lands.
  - `ui_rules_deltas`: aggregate by Quest build (`coalesce(nullIf(rules_version, ''), 'unknown')`, collapsing `NULL` from older `review_runs` and `'unknown'` from `sessions`/`decisions` into one labeled `'unknown'` row across every source) across `v_priced_sessions`, `review_runs`/`review_rounds`/`v_finding_outcomes`, and `v_escaped_bugs`, reporting PR counts, 7-day mature merges & escapes, rounds/PR, settled refutation %, and mean spend/PR with completeness flags. Label the panel as a comparison across Quest builds (`rules_version`).
  - Define plain read-only ClickHouse views queried by Grafana through `quest_grafana` (with ClickHouse query cache and no refreshable materialized views; keep `EXPLAIN` and cold-query complexity flat and reference expensive views or CTEs such as `v_breakages` and `v_pr_cost` once, since ClickHouse plans every inlined copy, as `0024_flat_cost_views.sql` explains).
- **Dashboard panels (`packages/server/dashboards/`):**
  - Render a stacked horizontal bar / timeline lifecycle waterfall panel on the PR Detail Grafana dashboard and an aggregated median/p90 lifecycle breakdown panel + table on Cost & Routing.
  - Render the `"PR escapes after a dismissal"` inspection-candidate table and Quest-build `rules_version` comparison table/chart on Bugs & Follow-ups (and cross-link `rules_version` on Cost & Routing), all querying ClickHouse `quest_ro`.

Tests: `packages/server/test/schema.test.ts` and the dashboard SQL validation suite seed PRs with multi-stage timestamps (including a backfilled `review_runs` row with century-shifted `ingested_at` and no reviewer session/event returning null for the review stage), tiebreaker-dismissed findings on culprit PRs vs. clean PRs, and PRs across two Quest builds plus `NULL`/`'unknown'` rows, verifying exact duration splits, repository-rename-safe culprit joins, collapsed `'unknown'` build buckets, refutation/escape rates, and generated Grafana panel SQL execution against `quest_ro`.

## Required

- [Replace packages/server custom UI with provisioned Grafana dashboards and JWT reverse proxy](/quest/m0/visibility/grafana-dashboards.md) - provides the typed Grafana dashboard generator, PR Detail dashboard, and ClickHouse SQL validation harness

## Related

- [Dispute ruling telemetry](/quest/m0/telemetry/dispute-rulings.md) - CLI `quest usage` dispute win-rate readout
- [Cross-host score-progress stall detection and verdict invariant](/quest/m0/advise-stop-sender.md) - populates `review_runs.disputes` and `rules_version` from live runs
