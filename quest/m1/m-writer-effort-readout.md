# [S] Read out M's Opus writer-effort trial

## Goal

Use the `m-writer-effort` cohort's 7-day escapes to choose M's default Opus effort and end the draw. Report first-round findings and mean cost per merged PR, including later fixes, beside the escape rates.

## Plan

- Prefer ClickHouse (`quest query` over `sessions`, `review_runs`, `v_pr_cost`, and `v_escaped_bugs` since `2026-11-29`, pooling across all enrolled repositories) with `quest usage --json --since 2026-11-29` as cross-check/fallback. Pool `m-writer-effort` rows by arm A (Opus high) and B (Opus medium) across all reported sizes, since an enrolled M PR can be resized. Pool only rows whose `model` and `effort` match their arm's treatment (`unknown` effort stays apart) and report mismatched rows separately. Sum `escaped` and `judged`, first-round findings and PR counts, and `mergedSpend.cost` and `mergedSpend.pulls` before taking rates and means. Report both denominators and call out missing hosts or incomplete session spend.
- Amended 2026-12-10 (maintainer, `/quest-plan` backlog audit): ✅ run an interim readout on `2026-12-24` (via `## Scheduled`) rather than waiting 7–9 weeks blindly for ~685 `judged` PRs per arm (which remains the full-power target for detecting a 10% -> 15% escape rise). If the interim readout shows a clear early stop (e.g., unacceptable escape rise or decisive cost/finding difference), recommend acting early; otherwise report current `judged` N, confidence bounds, and schedule the next check.
- Show uncertainty on the difference in escape rates. Escapes a fix in `unreadFixes` could decide stay out of `judged`, and arm costs are lower bounds, so check `unreadFixes` before reading either. Recommend medium if the data rule out a rise of 5 percentage points and it saves money. Recommend high if the data show an unacceptable rise or remain inconclusive.
- Take the effort choice to the maintainer with the readout, then remove the cohort and set M's first writer to the selected effort. Keep historical records readable.
- Report mixed-effort exposure where transcript or model/effort records establish it, starting from each row's `offArm` count: an armed PR stays in its first line's arm when a later writer continues it off the arm ([kixel-ai/quest#1310](https://github.com/kixel-ai/quest/pull/1310)). Show whether excluding those PRs from the arm rates changes the recommendation. A session's priced effort alone cannot establish that every turn used it. [Retrospective](https://github.com/kixel-ai/quest/issues/1238)

## Role

- advice

## Scheduled

- 2026-12-24 - interim readout of `m-writer-effort` (two weeks from 2026-12-10; full power target ~685 `judged` PRs/arm)

## Related

- [Routing evidence archive](https://github.com/kixel-ai/quest/blob/00ccce59737cbe982152be3e9d2916aebf9520eb/quest/m1/routing-evidence/README.md#L245-L310) - the audit and agreed primary metric
- [Read out L Neon backup writer pilot](/quest/m1/l-neon-writer-readout.md) - sibling active writer cohort readout
- [Read out XL Neon backup writer pilot](/quest/m1/xl-neon-writer-readout.md) - sibling active writer cohort readout
- [Read out pre-start quest advice A/B](/quest/m1/plan-advice-readout.md) - sibling active pre-start advice A/B readout
