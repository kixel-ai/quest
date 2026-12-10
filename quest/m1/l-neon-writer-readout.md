# [S] Read out L Neon backup writer pilot

## Goal

Evaluate the `l-neon-writer` 75/25 A/B cohort (`packages/cli/src/models.ts`, started 2026-12-07 in [kixel-ai/quest#1650](https://github.com/kixel-ai/quest/pull/1650): `Opus high -> Neon high -> Sol xhigh` vs `Opus high -> Sol xhigh` on `L` quests) using ClickHouse (`quest query`) across all repositories, measuring first-round findings, review rounds, hand-backs, mean cost including later fixes, mature 7-day `## Caused by` escapes, and shared Antigravity quota pressure alongside advice and tiebreakers—and recommend to the maintainer whether to keep Neon high as the `L` backup writer, revert to Sol xhigh, or keep sampling.

Non-goals: evaluating `XL` (tracked in [xl-neon-writer-readout.md](/quest/m1/xl-neon-writer-readout.md)) or changing `WRITERS` without maintainer sign-off.

## Plan

Added 2026-12-10 (maintainer, `/quest-plan` backlog audit) so every active A/B cohort in `packages/cli/src/models.ts` has a dedicated readout quest.

- Query ClickHouse (`quest query` over `sessions`, `review_runs`, `v_pr_cost`, and `v_escaped_bugs` since `2026-12-07`, with `quest usage` as cross-check) pooling all enrolled `l-neon-writer` PRs across repositories.
- Separate PRs where Neon actually ran from Opus-written PRs (per `#1014`, attribute both by arm intent-to-treat and by actual writer model/effort), report sample size N and Wilson 95% intervals on escape rates, and report any Antigravity usage-limit / outage contention against advice and tiebreaker calls.
- If the interim sample on `2026-12-24` is still too thin to decide, record current counts and reschedule; otherwise present the keep/revert recommendation to the maintainer and remove the cohort once settled.

## Role

- advice

## Scheduled

- 2026-12-24 - interim readout (two weeks after enrollment stabilized; mature 7-day escape window from 2026-12-07)

## Related

- [Read out XL Neon backup writer pilot](/quest/m1/xl-neon-writer-readout.md) - sibling `XL` cohort from `#1650`
- [Read out M's Opus writer-effort trial](/quest/m1/m-writer-effort-readout.md) - sibling writer cohort readout
- [Model check](/quest/m1/model-check.md) - owns `packages/cli/src/models.ts` tables
