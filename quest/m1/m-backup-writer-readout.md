# [S] Read out M backup writer pilot

## Goal

Evaluate the `m-backup-writer` A/B cohort (`COHORTS` in `packages/cli/src/models.ts`, started 2026-12-12 at 75/25 and flipped to 25/75 the same day: arm A, now 25%, runs `WRITERS.M` in order, `claude-opus-5-5 high` first; arm B, now 75%, starts on the list's second entry, `gpt-6.3-astra medium`, then the rest in order) using ClickHouse (`quest query`) across all repositories, measuring first-round findings, review rounds, hand-backs, closed-unmerged rate, mean API and `$200/mo` subscription-effective cost (`v_subscription_multipliers`) including later fixes, Codex quota pressure against review seats and `L`/`XL` writing, and mature 7-day `## Caused by` escapes—and recommend to the maintainer whether `gpt-6.3-astra medium` should lead `M` quests or remain secondary to `claude-opus-5-5 high`.

## Plan

Retargeted 2026-12-12 (maintainer) from `m-writer-effort` (Opus `high` vs `medium`, retired after Opus `medium` saved only `~$0.024/session` sub-effective while trending slightly worse on first-round findings and early 7-day escapes; `L` and `XL` moved 100% to Astra-first).

- Query ClickHouse (`quest query` over `sessions`, `review_runs`, `v_review_rounds`, `v_pr_cost`, and `v_escaped_bugs` since `2026-12-12`) pooling all enrolled `m-backup-writer` PRs (including closed-unmerged PRs for cost/abandonment, restricting escape rates to mature merged PRs with a 7-day window) across repositories.
- Compare arm A (Opus `high`-first) against arm B (Astra `medium`-first) both intent-to-treat and by actual writer model/effort (`#1014`), reporting sample size N, API and `$200/mo` subscription-effective cost, Codex quota contention with review seats and `L`/`XL` writers, and Wilson 95% intervals on escape rates.
- If the interim sample on `2026-12-26` is still too thin to decide, record current counts and reschedule; otherwise present the Opus-first vs Astra-first recommendation to the maintainer and remove the cohort once settled.

## Role

- advice

## Scheduled

- 2026-12-26 - interim readout (two weeks after `m-backup-writer` started; mature 7-day escape window from 2026-12-12)

## Related

- [Routing evidence archive](https://github.com/kixel-ai/quest/blob/00ccce59737cbe982152be3e9d2916aebf9520eb/quest/m1/routing-evidence/README.md#L245-L310) - earlier audit and primary metrics
- [Read out pre-start quest advice A/B](/quest/m1/plan-advice-readout.md) - sibling active pre-start advice A/B readout
- [Model check](/quest/m1/model-check.md) - owns `packages/cli/src/models.ts` tables
