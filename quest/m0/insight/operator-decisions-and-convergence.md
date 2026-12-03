# [M] Surface human-vs-AI decision convergence and reviewer ROI in ClickHouse

## Goal

`kixel.quest` ingests agent-posted `POST /ingest/decisions` records and posted review runs into ClickHouse and distills them into a concise **Convergence & Reviewer ROI** section on `/routing` (and via curated SQL views for `quest query`), showing:

- **Human vs AI convergence:** weekly agreement rate on agent-surfaced decisions (recommended vs alternate vs override) and counterfactual auto-merge simulation ("low-risk + score >= N would have saved X taps with Y rejections and Z escapes").
- **Reviewer ROI per model/seat/harness:** dollar spend, PRs reviewed, findings/PR, fixed vs refuted (false-positive) rate, wrong-approach catches (scores 0–3), unique catches vs other seats, shadow-seat comparisons, risk-classifier override rate (`classified` vs final `tier`), and escaped bugs missed.
- **Cost distillation:** per-PR cost, per-repo weekly spend, and wasted spend on closed-unmerged PRs.

Non-goals: web inbox prompt/merge-card taps (cut in the [visibility epic](/quest/m0/visibility/README.md)), R2 raw log writes, auto-lowering any merge gate without maintainer sign-off, or dumping unpaginated raw decision logs on primary pages.

## Plan

Amended 2026-12-01 (maintainer, `/quest-plan`, see [visibility epic](/quest/m0/visibility/README.md)): dropped the retired Cloudflare web-inbox prompt/tap persistence and R2 replay steps; implement directly as ClickHouse views (`v_model_cells`, `v_reviewer_roi`, `v_decision_convergence`) and thin UI tables on `/routing`.

- Compute per-seat/per-model reviewer ROI (including shadow seat vs primary seat unique catches and 0–3 wrong-approach catches), risk-classifier override rates, and closed-unmerged PR wasted spend in ClickHouse SQL views over `review_runs`, `review_rounds`, `review_findings`, `decisions`, `sessions`, and the effective merged breakages used by `v_escaped_bugs`, including [maintainer corrections](/quest/m0/insight/breakage-corrections.md).
- Read each posted finding's outcome from `v_finding_outcomes`, where an explicit verdict outranks a supersession. Exclude `superseded` findings from reviewer precision and ROI numerators and denominators. Report open ones (`''`) separately as unobserved and require an explicit `fixed` outcome to count a fix.
- Surface distilled top-line numbers and compact comparison tables on `/routing`, keeping raw per-PR and per-decision rows accessible via paginated drill-downs and `quest query`.

Tests: seeded ClickHouse fixtures verify counterfactual auto-merge simulation, reviewer ROI unique-catch counts (including shadow seats and escaped breakages), and closed-unmerged PR wasted spend.

The December mistake audit found four fixes that cited an earlier signal. `v_escaped_bugs` identifies the culprit and fix. `v_finding_outcomes` identifies a finding by repository, PR, session, round and finding number. If imported, resolve an explicit reference against the culprit review, preserve its disposition when the culprit landed and show a later reversal separately. Exercise an accepted-then-revisited finding, a numbered finding, a carried finding and an ambiguous reference. Report unknown for an unidentifiable finding, including a red check alone. Where historical records cannot establish the disposition at landing, report it as unknown. The [finding history change](https://github.com/kixel-ai/quest/pull/1253) supplies the recorded outcomes.

## Waiting

- Maintainer: When a fix explicitly identifies a finding on its culprit, should the escape report show how reviewers and the maintainer handled it? [1299](https://github.com/kixel-ai/quest/issues/1299)
  - Plan explicit attribution (Recommended) - The audit found four such pairs. A stable finding reference and its disposition at landing distinguish a missed finding from an accepted risk later revisited.
  - Close and keep manual attribution - Four cases may not justify a new reference in the reporting data.
- Maintainer: If explicit attribution is imported, where should the fix identify the finding? [1299](https://github.com/kixel-ai/quest/issues/1299)
  - Accept an optional reference in the fix’s attribution (Recommended) - A published reference can be resolved against the culprit’s recorded session, round and finding and rechecked on replay.
  - Use a maintainer-curated link - Avoids a new author-facing convention but adds a manual step and needs durable storage for corrections.

## Closes

- [#1299](https://github.com/kixel-ai/quest/issues/1299)

## Required

- [Thin visibility web UI](/quest/m0/visibility/ui.md) - hosts `/routing` on ClickHouse
- [Routing view: quality against cost for every cell](/quest/m0/insight/routing-view.md) - shares the cost, escape, and reviewer cell layer
