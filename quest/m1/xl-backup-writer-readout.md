# [S] Read out XL backup writer pilot

## Goal

Evaluate the `xl-backup-writer` 75/25 A/B cohort (`COHORTS` in `packages/cli/src/models.ts`, started 2026-12-12 in [kixel-ai/quest#1874](https://github.com/kixel-ai/quest/pull/1874): arm A 75% runs `WRITERS.XL` in order, Opus xhigh first; arm B 25% starts on the list's second entry, Astra xhigh, then the rest in order) using ClickHouse (`quest query`) across all repositories, measuring first-round findings, review rounds, hand-backs, closed-unmerged rate, mean cost including later fixes, and mature 7-day `## Caused by` escapes—and recommend to the maintainer whether the backup writer should lead `XL` quests (or remain secondary to Opus xhigh).

Non-goals: evaluating `L` (tracked in [l-backup-writer-readout.md](/quest/m1/l-backup-writer-readout.md)), or changing `WRITERS` without maintainer sign-off.

## Plan

Added 2026-12-10 (maintainer, `/quest-plan` backlog audit) so every active A/B cohort in `packages/cli/src/models.ts` has a dedicated readout quest. Retargeted 2026-12-12 (maintainer, [kixel-ai/quest#1874](https://github.com/kixel-ai/quest/pull/1874)) from the `xl-neon-writer` Neon-first pilot (2026-12-07 to 2026-12-12) after Neon hit its quota.

- Query ClickHouse (`quest query` over `sessions`, `review_runs`, `v_pr_cost`, and `v_escaped_bugs` since `2026-12-12`) pooling all enrolled `xl-backup-writer` PRs (including closed-unmerged PRs for cost/abandonment, restricting escape rates to mature merged PRs with a 7-day window) across repositories.
- Compare arm A (Opus-first) against arm B (backup-first) both intent-to-treat and by actual writer model/effort (`#1014`), and report sample size N and confidence bounds. Report the earlier `xl-neon-writer` arm-B PRs separately as directional Neon evidence.
- Because `XL` volume is low, treat `2027-01-02` as an interim checkpoint: if sample size is too thin, record counts (noting pooled `L`+`XL` directional evidence from [l-backup-writer-readout.md](/quest/m1/l-backup-writer-readout.md)) and reschedule; otherwise put the Opus-first vs backup-first choice to the maintainer and remove the cohort once settled.

## Role

- advice

## Scheduled

- 2027-01-02 - interim readout (three weeks after the cohort restarted, given lower `XL` PR volume)

## Related

- [Read out L backup writer pilot](/quest/m1/l-backup-writer-readout.md) - sibling `L` cohort
- [Read out M's Opus writer-effort trial](/quest/m1/m-writer-effort-readout.md) - sibling writer cohort readout
- [Model check](/quest/m1/model-check.md) - owns `packages/cli/src/models.ts` tables
