# [S] Read out L backup writer pilot

## Goal

Evaluate the `l-backup-writer` 75/25 A/B cohort (`COHORTS` in `packages/cli/src/models.ts`, started 2026-12-12 in [kixel-ai/quest#1874](https://github.com/kixel-ai/quest/pull/1874): arm A 75% runs `WRITERS.L` in order, Astra 6.3 high first; arm B 25% starts on the list's second entry, Opus 5.5 high, then the rest in order) using ClickHouse (`quest query`) across all repositories, measuring first-round findings, review rounds, hand-backs, closed-unmerged rate, mean API and $200/mo subscription-effective cost (`v_subscription_multipliers`) including later fixes, Codex quota pressure against review seats, and mature 7-day `## Caused by` escapes—and recommend to the maintainer whether Astra high should remain primary for `L` quests or revert to Opus high.

Non-goals: evaluating `XL` (tracked in [xl-backup-writer-readout.md](/quest/m1/xl-backup-writer-readout.md)), or changing `WRITERS` without maintainer sign-off.

## Plan

Added 2026-12-10 (maintainer, `/quest-plan` backlog audit) so every active A/B cohort in `packages/cli/src/models.ts` has a dedicated readout quest. Retargeted 2026-12-12 (maintainer, [kixel-ai/quest#1874](https://github.com/kixel-ai/quest/pull/1874)) from the `l-neon-writer` Neon-first pilot (2026-12-07 to 2026-12-12) after Neon hit its quota.

- Query ClickHouse (`quest query` over `sessions`, `review_runs`, `v_pr_cost`, and `v_escaped_bugs` since `2026-12-12`) pooling all enrolled `l-backup-writer` PRs (including closed-unmerged PRs for cost/abandonment, restricting escape rates to mature merged PRs with a 7-day window) across repositories.
- Compare arm A (Astra-first) against arm B (Opus-first) both intent-to-treat and by actual writer model/effort (`#1014`), and report sample size N, subscription-effective cost, Codex quota contention with reviews, and Wilson 95% intervals on escape rates. Report the earlier `l-neon-writer` arm-B PRs separately as directional Neon evidence.
- If the interim sample on `2026-12-26` is still too thin to decide, record current counts and reschedule; otherwise present the Astra-first vs Opus-first recommendation to the maintainer and remove the cohort once settled.

## Role

- advice

## Scheduled

- 2026-12-26 - interim readout (two weeks after the cohort restarted; mature 7-day escape window from 2026-12-12)

## Related

- [Read out XL backup writer pilot](/quest/m1/xl-backup-writer-readout.md) - sibling `XL` cohort
- [Read out M's Opus writer-effort trial](/quest/m1/m-writer-effort-readout.md) - sibling writer cohort readout
- [Model check](/quest/m1/model-check.md) - owns `packages/cli/src/models.ts` tables
