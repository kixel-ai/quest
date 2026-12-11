# [S] Read out pre-start quest advice A/B

## Goal

Evaluate the pre-start `quest advise --quest <path>` deterministic A/B (`PLAN_ADVICE_SHARE` in `packages/cli/src/models.ts`, started 2026-12-09 in [kixel-ai/quest#1718](https://github.com/kixel-ai/quest/pull/1718): 75% on `L`/`XL`, 25% on `M`, hashed via `plan-advice:<path>`) using ClickHouse (`quest query`) across all Quest repositories, comparing advised vs control PRs on total spend (including advice cost and later fix PRs), review rounds, hand-backs, mid-PR maintainer reversals/reworks, and mature 7-day `## Caused by` escapes—and recommend to the maintainer whether to expand, keep, narrow (e.g. `L`/`XL` only), or drop pre-start advice.

Non-goals: running offline replay evals or changing `PLAN_ADVICE_SHARE` without maintainer sign-off.

## Plan

Added 2026-12-10 (maintainer, `/quest-plan` backlog audit) so every active A/B in `packages/cli/src/models.ts` has a dedicated readout quest.

- Recompute the deterministic `plan-advice:<path>` arm across all enrolled `M`, `L`, and `XL` `code` quests started since `2026-12-09` (including closed-unmerged PRs for spend and abandonment; separate `M` from `L`/`XL` because their treatment shares differ: 25% vs 75%, and restrict 7-day escape rates to mature merged PRs).
- Query ClickHouse (`quest query` over `sessions`, `review_runs`, `v_pr_cost`, and `v_escaped_bugs`) for total PR spend (including pre-start advice spend), review rounds, hand-backs, closed-unmerged rate, and mature 7-day escapes with Wilson 95% confidence bounds.
- Report how often pre-start advice caught a real design flaw or prompted a plan simplification vs adding pure latency/cost, and check shared Antigravity quota impact.
- If the `2026-12-24` interim sample is still immature, record current counts and reschedule; otherwise put the expand / narrow / drop decision to the maintainer.

## Role

- advice

## Scheduled

- 2026-12-24 - interim readout (two weeks after `#1718` shipped, giving a 7-day mature escape window for week-1 PRs)

## Related

- [Read out M's Opus writer-effort trial](/quest/m1/m-writer-effort-readout.md) - sibling writer cohort readout
- [Model check](/quest/m1/model-check.md) - owns `packages/cli/src/models.ts` tables
