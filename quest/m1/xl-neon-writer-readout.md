# [S] Read out XL Neon backup writer pilot

## Goal

Evaluate the `xl-neon-writer` 75/25 A/B cohort (`packages/cli/src/models.ts`, started 2026-12-07 in [kixel-ai/quest#1650](https://github.com/kixel-ai/quest/pull/1650): `Opus xhigh -> Neon high -> Sol xhigh` vs `Opus xhigh -> Sol xhigh` on `XL` quests) using ClickHouse (`quest query`) across all repositories, measuring first-round findings, review rounds, hand-backs, mean cost including later fixes, mature 7-day `## Caused by` escapes, and shared Antigravity quota pressure—and recommend to the maintainer whether to keep Neon high as the `XL` backup writer, revert to Sol xhigh, or keep sampling.

Non-goals: evaluating `L` (tracked in [l-neon-writer-readout.md](/quest/m1/l-neon-writer-readout.md)) or changing `WRITERS` without maintainer sign-off.

## Plan

Added 2026-12-10 (maintainer, `/quest-plan` backlog audit) so every active A/B cohort in `packages/cli/src/models.ts` has a dedicated readout quest.

- Query ClickHouse (`quest query` over `sessions`, `review_runs`, `v_pr_cost`, and `v_escaped_bugs` since `2026-12-07`, with `quest usage` as cross-check) pooling all enrolled `xl-neon-writer` PRs across repositories.
- Separate PRs where Neon actually ran from Opus-written PRs (per `#1014`, report both intent-to-treat arm totals and actual-writer model/effort cells), report sample size N and confidence bounds, and note any Antigravity quota contention with advice/tiebreakers.
- Because `XL` volume is low, treat `2026-12-31` as an interim checkpoint: if sample size is too thin, record counts (noting pooled `L`+`XL` directional evidence from [l-neon-writer-readout.md](/quest/m1/l-neon-writer-readout.md)) and reschedule; otherwise put the keep/revert choice to the maintainer and remove the cohort once settled.

## Role

- advice

## Scheduled

- 2026-12-31 - interim readout (three weeks from 2026-12-10 given lower `XL` PR volume)

## Related

- [Read out L Neon backup writer pilot](/quest/m1/l-neon-writer-readout.md) - sibling `L` cohort from `#1650`
- [Read out M's Opus writer-effort trial](/quest/m1/m-writer-effort-readout.md) - sibling writer cohort readout
- [Model check](/quest/m1/model-check.md) - owns `packages/cli/src/models.ts` tables
