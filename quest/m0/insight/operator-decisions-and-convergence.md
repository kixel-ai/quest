# [M] Persist all operator decisions and surface human-vs-AI convergence and reviewer ROI

## Goal

Every human operator action in the web app (`prompt_created`, `prompt_answered`, `merge_tapped`, `delete_tapped` with reason, `followup_answered`, `card_skipped`, `class_revoked`) is durably appended to the immutable R2 raw log alongside agent-posted `POST /decisions` records (stopping all destructive `DELETE`s of draft prompts, `card_answers`, and `card_skips`). `kixel.quest` distills these records plus posted review rounds into a concise **Convergence & Reviewer ROI** view showing:

- **Human vs AI convergence:** weekly agreement rate on prompts (chose recommended vs alternate vs free-text override, separating bulk accept from individual choice) and merge cards (merged vs deleted by reason), prompt wait latency (`created_at` to `answered_at`), and counterfactual auto-merge simulation ("low-risk + score >= N would have saved X taps with Y rejections and Z escapes").
- **Reviewer ROI per model/seat/harness:** dollar spend, PRs reviewed, findings/PR, fixed vs refuted (false-positive) rate, wrong-approach catches (scores 0-3), unique catches vs other seats (wiring `rounds.defects()`), shadow-seat comparisons, risk-classifier override rate (`classified` vs final `tier`), and escaped bugs missed.
- **Cost distillation:** per-PR cost, per-repo weekly spend, and wasted spend on closed-unmerged/deleted PRs.

Non-goals: auto-lowering any merge gate without maintainer sign-off, or dumping unpaginated raw decision logs on the primary page.

## Plan

Found by the 2026-11-29 telemetry audit:

- Draft PR `prompts` are permanently `DELETE`d once resolved (`src/inbox.ts:304`), `card_answers` and `card_skips` are `DELETE`d when a PR closes (`src/repository.ts:2994-2995`), `prompts` lacks `created_at`, `Delete` taps capture no reason, and none of these events reach the R2 raw log.
- `rounds.match()` and `rounds.defects()` (`src/rounds.ts:784-834`) are dead code, `seat='shadow'` is invisible in `/factory`, review scores (0-10) and `review_records.classified` overrides are never aggregated, and `routing.arm` / `routing.passed` have no rollup.

Changes:

- Add `created_at` to `prompts` and `reason` to `taps`; stop deleting answered/closed `prompts`, `card_answers`, and `card_skips` (archive/mark closed instead) and record structured follow-up keep/drop and recommendation-agreement fields.
- Append every operator decision and tap event into the R2 raw log (`log/posts/` or `log/repository/<id>/`) so DuckDB and `just rebuild` preserve complete decision history.
- Wire `rounds.defects()` and `review_rounds` + `session_records` (`role='reviewing'`) to compute per-seat/per-model reviewer ROI (including shadow seat vs primary seat unique catches and 0-3 wrong-approach catches) and closed-unmerged PR wasted spend.
- Surface distilled top-line numbers and compact comparison tables on `/factory` (`/stats`) and `/factory/routing`, keeping raw per-PR and per-decision dumps behind paginated drill-downs.

Tests: closing a PR or resolving a draft prompt preserves its decision and agreement record in SQLite and R2 across `just rebuild`; `Delete` captures its reason; counterfactual auto-merge simulation and reviewer ROI unique-catch counts match seeded fixtures including shadow seats and escaped breakages.

## Required

- [Routing view: quality against cost for every cell](/quest/m0/insight/routing-view.md) - shares the cost, escape, and reviewer cell layer
