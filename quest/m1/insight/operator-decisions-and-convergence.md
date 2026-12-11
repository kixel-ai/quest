# [M] Surface decision convergence, auto-merge outcomes, and closed-unmerged spend in ClickHouse

## Goal

Add a concise **Decision Convergence & Wasted Spend** section to the provisioned Grafana **Cost & Routing** dashboard (`packages/server/dashboards/`) and curated read-only ClickHouse SQL views (`quest query`), showing:

- **Human vs AI decision convergence:** weekly agreement rate on agent-surfaced decisions (recommended vs alternate vs override) by category, asker, and `rulesVersion`, plus unasked (`Agent:`) decision share once [unasked-decisions.md](/quest/m0/telemetry/unasked-decisions.md) lands.
- **Auto-merge outcomes vs `Ask first` exclusions:** track actual auto-merged PR volume and 7-day escape rates against PRs held by `Ask first` exclusions (`quest-plan/*`, `quest-import/*`, reviewer-flagged decisions, low-confidence/hand-back PRs), replacing pre-2026-12-08 counterfactual auto-merge simulation.
- **Closed-unmerged wasted spend:** weekly per-repo and per-model dollar spend on PRs closed without merging alongside merged per-PR cost.

Non-goals: Reviewer ROI per model/seat/harness (unified in [routing-view.md](/quest/m1/insight/routing-view.md)); retired shadow-seat comparisons; pre-2026-12-08 counterfactual auto-merge simulation (superseded when interactive `/quest-run` enabled auto-merge for clean write-access PRs); web inbox prompt taps; or auto-lowering any merge gate without maintainer sign-off.

## Plan

Amended 2026-12-10 (maintainer, `/quest-plan` backlog audit): ✅ deduplicate Reviewer ROI into [routing-view.md](/quest/m1/insight/routing-view.md), drop retired shadow-seat comparisons and obsolete pre-2026-12-08 counterfactual auto-merge simulation, and focus this quest on decision convergence, actual auto-merge vs `Ask first` outcomes, and closed-unmerged wasted spend over ClickHouse + Grafana (`packages/server/dashboards/`, per [#1665](https://github.com/kixel-ai/quest/pull/1665)) (rejected: keeping duplicate Reviewer ROI and shadow/counterfactual scope).

- Build flat read-only ClickHouse views (`v_decision_convergence`, `v_wasted_spend`, and auto-merge vs `Ask first` outcome view) accessible to `quest_grafana` over `decisions`, `sessions`, `pull_requests`, `review_runs`, and `v_escaped_bugs`.
- Surface distilled top-line stats and compact comparison tables in the provisioned Grafana **Cost & Routing** dashboard (`packages/server/dashboards/`), with Grafana PR Detail data links for drill-down and `quest query` access to the same views.

Tests: seeded ClickHouse + Grafana SQL tests in `packages/server/test/` verifying weekly decision agreement/override rates, auto-merge vs `Ask first` escape and hold breakdowns, and closed-unmerged PR wasted spend attribution.

## Required

- [Routing view: writer frontier, unified Reviewer ROI, active A/B cohorts, and coverage](/quest/m1/insight/routing-view.md) - establishes the Cost & Routing dashboard layout and shared cost/escape views

## Related

- [Unasked decision telemetry](/quest/m0/telemetry/unasked-decisions.md) - adds unasked `Agent:` entries to `decisions`
