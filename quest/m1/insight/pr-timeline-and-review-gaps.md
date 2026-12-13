# [M] Split review duration from inter-round gaps and add single-PR timeline drill-down

## Goal

Split `ui_pr_lifecycle.review_ms` into active reviewer occupancy (`review_active_ms`) versus inter-round rework and wait gaps (`review_gap_ms`), and add a chronological `ui_pr_timeline` ClickHouse view plus a single-PR drill-down page in `packages/server/dashboards/` over existing telemetry tables so operators can inspect any slow or expensive PR end to end.

Non-goals: reviving `otel_spans` (scheduled for deletion in [server-post-cutover-cleanup.md](/quest/m1/slim-quest/server-post-cutover-cleanup.md)), adding OpenTelemetry SDKs or cross-harness trace propagation, or adopting DORA metric framing.

## Plan

Decided 2026-12-12 (maintainer): ✅ split `ui_pr_lifecycle.review_ms` into active reviewer time vs. inter-round gaps and expose a `ui_pr_timeline` ClickHouse view plus a PR detail drill-down page in `packages/server/dashboards/` built directly over existing domain tables (rejected: `quest query`-only view with no dashboard page; reviving `otel_spans` / OTel CI/CD semantic conventions / DORA metrics).

Currently `ui_pr_lifecycle` (`packages/server/migrations/0028_lifecycle_rules.sql:29,81`) computes `review_ms = span(min(reviewer.start), max(reviewer.end))`, collapsing all author rework, CI runs, human decision waits, and coordinator handoff lag between rounds into `review_ms` (e.g., 16 min median elapsed vs. 1.75 min median reviewer occupancy, and 320 min vs. 6 min at p90).

Implementation notes:

- Add a ClickHouse migration updating `ui_pr_lifecycle` to keep `review_ms` (total review-window span) while adding:
  - `review_active_ms`: merged (union) wall-clock time during which at least one reviewing session on the PR was active (so parallel Codex+Claude seats don't double-count wall occupancy), plus `review_session_ms` (sum of reviewer session durations for compute/occupancy comparisons), and
  - `review_gap_ms`: `greatest(0, review_ms - review_active_ms)` measuring inter-round rework, CI, human decision, and handoff gaps.
- Add a flat read-only `ui_pr_timeline` ClickHouse view (readable by `quest_ro`) for a PR `(repository_id, number)` that UNIONs chronological events (`kind`, `at`, `end_at`, `duration_ms`, `actor`, `status`, `detail`) from existing tables already ingested:
  - `v_sessions` (implementing, iterating, reviewing, advising sessions with model/effort/cost/waits),
  - `v_review_runs` / `v_review_rounds` (round outcomes, scores, findings counts),
  - `decisions` (asked/unasked decisions and deduplicated `answer_ms`),
  - `queue_events` (queued, testing, dropped, landed transitions with drop reasons),
  - `v_host_gate_runs` (gated commands and admission waits attributed to the PR),
  - `ci_runs` (workflow/job runs matching the PR's heads/branch where linked), and
  - `pull_events` (opened, ready, review, merged/closed).
- Add a PR detail drill-down view in `packages/server/dashboards/` (querying `ui_pr_lifecycle` + `ui_pr_timeline` for a selected `(repository, number)`) and link PR numbers in the existing Overview, Cost, Quality, and Models tables to it.

Tests: seeded ClickHouse view and dashboard tests in `packages/server/test/` verifying parallel two-seat reviewer rounds merge into wall-clock `review_active_ms` with accurate `review_gap_ms`, `ui_pr_timeline` returns ordered events across all source tables for a PR without leaking other PRs, and the dashboard PR detail endpoint renders and bounds query results cleanly.

## Related

- [Clean up packages/server post-cutover and move sync-tree out of public CLI](/quest/m1/slim-quest/server-post-cutover-cleanup.md) - drops unused `otel_spans` table
- [Fix asked-decision PR attribution for coordinators](/quest/m0/telemetry/decision-pr-attribution.md) - ensures coordinator decisions appear on the right PR timeline
- [Expand server schema for decision dialogId and deduplicated dialog wait](/quest/m0/telemetry/decision-dialog-id-server.md) - deduplicates batched dialog waits in `ui_pr_lifecycle`
- [Routing view: writer frontier, unified Reviewer ROI, active A/B cohorts, and coverage](/quest/m1/insight/routing-view.md) - companion Models/Cost tables linking to PR drill-downs
