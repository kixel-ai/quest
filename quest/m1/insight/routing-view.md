# [M] Routing view: writer frontier, unified Reviewer ROI, active A/B cohorts, and coverage

## Goal

Extend the existing provisioned Grafana **Cost & Routing** dashboard (`packages/server/dashboards/`, which already ships `v_model_cells`, `ui_reviewers`, `ui_culprits`, and `v_pr_cost`) and its ClickHouse read-only SQL views so the maintainer can compare quality against cost across every repository without running ad-hoc scripts:

- **Writers:** mean cost per merged PR (all sessions plus later fix PRs via `v_pr_cost`) with median and a lightweight SQL dispersion bound (e.g. normal/t or Wilson interval for rates, IQR/stddev for cost—no ClickHouse bootstrap resampling), plotted against first-round findings/PR, review rounds, hand-backs, fall-throughs, and mature 7- and 28-day escape rates (using an explicit maturity window rather than restricting mature escapes to `$days` `1, 7, 30`).
- **Unified Reviewer ROI (single home; deduplicated from `operator-decisions-and-convergence.md`):** per seat model/effort and risk tier, show dollar spend, PRs reviewed, findings/PR, fixed vs refuted rate (reading `v_finding_outcomes`, excluding `superseded` from numerators/denominators, keeping unobserved open findings separate), wrong-approach catches (scores 0–3), unique catches vs the peer seat on the same heads, risk-classifier override rate (`classified` vs final `tier`), and escaped bugs missed (from `v_escaped_bugs` including maintainer corrections).
- **Active A/B cohorts:** tally each live experiment arm (`m-writer-effort`, `l-neon-writer`, `xl-neon-writer`, `plan-advice`) with current mature sample size, PRs needed for its target MDE, and projected ETA at current merge rate—counted by the model/effort that actually ran (`#1014`).
- **Coverage:** share of merged PRs with measured session spend vs missing/unattributed data by host.

Every cell shows its PR count, links to the PRs behind it, and stays visible when thin (marked thin).

Non-goals: retired `advisor-2026-11`, retired `shadow` seats, or custom Hono HTML/CSS pages (superseded by Grafana in [#1665](https://github.com/kixel-ai/quest/pull/1665)); deterministic bootstrap resampling inside ClickHouse SQL; adding live GitHub push-access API calls inside `packages/server` for unmerged fix PRs (keep ClickHouse merged breakages via `v_escaped_bugs` as the confirmed series); or a blended score across axes.

## Plan

Amended 2026-12-10 (maintainer, `/quest-plan` backlog audit): ✅ rewrite and deduplicate against already-shipped `quest-cost` Grafana panels and ClickHouse views (`v_model_cells`, `ui_reviewers`, `ui_culprits`, `v_pr_cost`), folding Reviewer ROI here from [operator-decisions-and-convergence.md](/quest/m1/insight/operator-decisions-and-convergence.md), dropping the bogus `Required` on `finder.md` (finder/reviewer/severity parsing already shipped in `v_escaped_bugs`), dropping ClickHouse bootstrap SQL and live GitHub permission checks, removing dead `advisor-2026-11`/shadow/web-UI scope, and covering the active `m-writer-effort`, `l-neon-writer`, `xl-neon-writer`, and `plan-advice` cohorts (rejected: keeping duplicate Reviewer ROI quests, SQL bootstrap resampling, and live forge permission calls).

Settled measurement rules:

- Attribute every writer and reviewer result under the model and effort that actually ran ([kixel-ai/quest#1014](https://github.com/kixel-ai/quest/pull/1014#issuecomment-7248801040)). Ladder exploration (`reviewShift`) adds samples for adjacent rungs rather than forming an A/B arm; only behavioral experiments (`m-writer-effort`, `l-neon-writer`, `xl-neon-writer`, `plan-advice`) appear in the Experiments table.
- Keep axes separate (no blended score, no review-score quality axis) and match `quest usage`'s 7- and 28-day mature escape windows (requiring PRs to be at least 7 or 28 days past merge before entering each window's denominator; compute mature rates over lifetime or an explicit maturity window so 1d/7d filters never divide by zero).
- Read finding outcomes from `v_finding_outcomes` (explicit verdict outranks supersession; exclude `superseded` from precision/ROI numerators and denominators; report unobserved open findings separately; require explicit `fixed` to count a fix).
- Keep all ClickHouse views flat and readable as `quest_grafana` (`packages/server/migrations/`), with Grafana XY + companion table panels in `packages/server/dashboards/`.

Tests: seeded ClickHouse + Grafana SQL tests in `packages/server/test/` verifying writer cell cost-plus-fixes attribution, mature 7d/28d escape windows (young PRs excluded), unified Reviewer ROI (`v_finding_outcomes` supersession handling, unique catches, wrong-approach 0–3 catches, classifier override rate, missed escapes), active cohort sample/ETA tallies, and host coverage breakdown.

## Related

- [Surface decision convergence and closed-unmerged spend in ClickHouse](/quest/m1/insight/operator-decisions-and-convergence.md) - companion Cost & Routing panels for decision agreement, auto-merge outcomes, and wasted unmerged spend
- [Accept a run's tier before the maintainer's override](/quest/m0/telemetry/posted-override.md) - separates reviewer tier raises from maintainer overrides in classifier override rate
- [Read posted reviews across repository renames](/quest/m0/telemetry/posted-review-renames.md) - adds `repository_id` resolution to `v_finding_outcomes`
