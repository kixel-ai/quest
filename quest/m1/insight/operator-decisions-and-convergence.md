# [M] Surface decision convergence and closed-unmerged spend in ClickHouse

## Goal

Add a concise **Decision Convergence & Wasted Spend** section to the built-in Quest dashboard's **Models** and **Spend** views (`packages/server/dashboards/`) and curated read-only ClickHouse SQL views (`quest query`), showing:

- **Human vs AI decision convergence:** weekly agreement rate on agent-surfaced decisions (recommended vs alternate vs override) by category, asker, and `rules_version`, plus the unasked (`Agent:`) decision share, whose records `quest` sends as unasked `local-choice` decisions.
- **Closed-unmerged wasted spend:** weekly per-repo and per-model dollar spend on PRs closed without merging alongside merged per-PR cost (both API list and `$200/mo` subscription-effective spend).

Non-goals: Reviewer ROI per model/seat/harness (unified in the Models view's Reviewer ROI over `ui_reviewer_pulls`); retired shadow-seat comparisons; pre-2026-12-08 counterfactual auto-merge simulation; auto-merge vs `Ask first` outcome breakdowns (split to [auto-merge-outcomes.md](/quest/m1/insight/auto-merge-outcomes.md) until merge-mode and exclusion provenance exist in ClickHouse); web inbox prompt taps; or auto-lowering any merge gate without maintainer sign-off.

## Plan

Amended 2026-12-10 (maintainer, `/quest-plan` backlog audit): ✅ deduplicate Reviewer ROI into the routing view quest (since landed as the Models view's Reviewer ROI) and drop retired shadow-seat comparisons and obsolete pre-2026-12-08 counterfactual auto-merge simulation (rejected: keeping duplicate Reviewer ROI and shadow/counterfactual scope).

Decided 2026-12-13 (afk, `/quest-afk` from pre-start `quest advise`): ✅ split auto-merge vs `Ask first` outcomes out to [auto-merge-outcomes.md](/quest/m1/insight/auto-merge-outcomes.md) because ClickHouse records neither auto-merge vs manual `/quest-merge` provenance nor key `Ask first` exclusions (reviewer-flagged decisions, changed paths, author write access, `AFK (unsure)` entries), replace stale Grafana and `pull_requests` references with the built-in Quest dashboard (`packages/server/dashboards/`) and current ClickHouse views (`v_pulls`, `v_landed`), and lock down the `v_decision_convergence` and `v_wasted_spend` invariants below (rejected: proxy heuristics over current ClickHouse tables that misclassify pre-2026-12-08 and manual merges; expanding this SQL/dashboard quest into CLI + wire + ingest telemetry changes).

- **`v_decision_convergence` (read-only ClickHouse view for `quest_ro`):**
  - Read `decisions` and resolve `decisions.repository` through `v_alias_lookup` (the table has no `repository_id`) so renamed repositories stay unified.
  - Compute agreement / alternate / override rates strictly over `surfaced AND answer IS NOT NULL` (excluding null-answer / explain prompts; `recommended`/`picked` are always null).
  - Group askers explicitly by `(role, harness, model, effort)` alongside category and `rules_version`, and compute the unasked (`NOT surfaced`) share at the week / asker / `rules_version` grain rather than inside `category = 'local-choice'`.
- **`v_wasted_spend` (read-only ClickHouse view for `quest_ro`):**
  - Define closed-unmerged PRs as `v_pulls WHERE state = 'closed'` excluding every PR in `v_landed` (`quest land` queue-landed PRs also carry `pulls.state = 'closed'` and `merged_at IS NULL`).
  - Bucket by outcome week (`closed_at` for closed-unmerged vs `landed_at` for landed), attribute per-model spend from session `models` parts (as `ui_spend` does) rather than `ui_writer_pulls` (which drops planning/review-only closed PRs and assigns all spend to one writer model), include both API list and `$200/mo` subscription-effective spend (`v_subscription_multipliers`) with completeness flags to match the Spend tab's `priceSwitch()`, and reference `v_landed`/`v_pr_cost` at most once per view to stay within `quest_ro`'s 1 GB / 10 s query limits.
- **Built-in Quest dashboard (`packages/server/dashboards/pages.ts`, `queries.ts`, `ui/dashboard.js`):** surface a Decisions view in the `models` tab and a Closed-Unmerged Wasted Spend section in the `cost` (Spend) tab, plus `/reports/*` drill-down links and `quest query` access to the same views.

Tests: seeded ClickHouse dashboard tests in `packages/server/test/` (extending `ui.test.ts` and `pages.test.ts` empty-store and `quest_ro` coverage) asserting queue-landed `state = 'closed'` PRs are excluded from wasted spend, null-answer surfaced decisions are excluded from agreement denominators, renamed repositories stay unified, and API vs subscription spend switches match `priceSwitch()`.

## Related

- [Track auto-merge outcomes vs Ask-first exclusions](/quest/m1/insight/auto-merge-outcomes.md) - split out until merge-mode and exclusion provenance land in ClickHouse
