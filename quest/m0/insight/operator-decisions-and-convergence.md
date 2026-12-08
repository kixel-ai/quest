# [M] Surface human-vs-AI decision convergence and reviewer ROI in ClickHouse

## Goal

`kixel.quest` ingests agent-posted `POST /ingest/decisions` records and posted review runs into ClickHouse and distills them into a concise **Convergence & Reviewer ROI** section on the provisioned Grafana Cost & Routing dashboard (and via curated SQL views for `quest query`), showing:

- **Human vs AI convergence:** weekly agreement rate on agent-surfaced decisions (recommended vs alternate vs override) and counterfactual auto-merge simulation ("low-risk + score >= N would have saved X taps with Y rejections and Z escapes").
- **Reviewer ROI per model/seat/harness:** dollar spend, PRs reviewed, findings/PR, fixed vs refuted (false-positive) rate, wrong-approach catches (scores 0–3), unique catches vs other seats, shadow-seat comparisons, risk-classifier override rate (`classified` vs final `tier`), and escaped bugs missed.
- **Cost distillation:** per-PR cost, per-repo weekly spend, and wasted spend on closed-unmerged PRs.

Non-goals: web inbox prompt/merge-card taps (cut in the [visibility epic](/quest/m0/visibility/README.md)), R2 raw log writes, auto-lowering any merge gate without maintainer sign-off, or dumping unpaginated raw decision logs on primary pages.

## Plan

Amended 2026-12-01 (maintainer, `/quest-plan`, see [visibility epic](/quest/m0/visibility/README.md)): dropped the retired Cloudflare web-inbox prompt/tap persistence and R2 replay steps; implement directly as ClickHouse views (`v_model_cells`, `v_reviewer_roi`, `v_decision_convergence`) and thin UI tables on `/routing`. Amended 2026-12-07 (maintainer, `/quest-plan`): render the Convergence & Reviewer ROI panels in the provisioned Grafana Cost & Routing dashboard (`packages/server/dashboards/`, per [grafana-dashboards.md](/quest/m0/visibility/grafana-dashboards.md)) instead of custom Hono UI tables.

- Compute per-seat/per-model reviewer ROI (including shadow seat vs primary seat unique catches and 0–3 wrong-approach catches), risk-classifier override rates, and closed-unmerged PR wasted spend in ClickHouse SQL views over `review_runs`, `review_rounds`, `review_findings`, `decisions`, `sessions`, and the effective merged breakages used by `v_escaped_bugs`, including maintainer corrections.
- Read each posted finding's outcome from `v_finding_outcomes`, where an explicit verdict outranks a supersession. Exclude `superseded` findings from reviewer precision and ROI numerators and denominators. Report open ones (`''`) separately as unobserved and require an explicit `fixed` outcome to count a fix.
- Surface distilled top-line numbers and compact comparison tables in the provisioned Grafana Cost & Routing dashboard (`packages/server/dashboards/`), keeping raw per-PR and per-decision rows accessible via Grafana table pagination/PR Detail data links and `quest query`.

Tests: seeded ClickHouse fixtures verify counterfactual auto-merge simulation, reviewer ROI unique-catch counts (including shadow seats and escaped breakages), and closed-unmerged PR wasted spend.

## Required

- [Routing view: quality against cost for every cell](/quest/m0/insight/routing-view.md) - shares the cost, escape, and reviewer cell layer
