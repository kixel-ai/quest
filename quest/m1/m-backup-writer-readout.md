# [S] Read out M backup writer pilot

## Goal

Evaluate the ended `m-backup-writer` pilot across all repositories. On 2026-12-12 the split between Opus high (A) and Astra medium (B) changed from 75/25 to 25/75. On 2026-12-13 the maintainer settled Astra-first routing for every code size and ended enrollment. Use the recorded arms for a retrospective.

## Plan

Retargeted 2026-12-12 (maintainer) from `m-writer-effort` (Opus `high` vs `medium`, retired after Opus `medium` saved only `~$0.024/session` sub-effective while trending slightly worse on first-round findings and early 7-day escapes; `L` and `XL` moved 100% to Astra-first).

- Query ClickHouse (`quest query` over `sessions`, `review_runs`, `v_review_rounds`, `v_pr_cost`, and `v_escaped_bugs` since `2026-12-12`) pooling all enrolled `m-backup-writer` PRs (including closed-unmerged PRs for cost/abandonment, restricting escape rates to mature merged PRs with a 7-day window) across repositories.
- Compare arm A (Opus `high`-first) against arm B (Astra `medium`-first) both intent-to-treat and by actual writer model/effort (`#1014`), reporting sample size N, API and `$200/mo` subscription-effective cost, Codex quota contention with review seats and `L`/`XL` writers, and Wilson 95% intervals on escape rates.
- Report uncertainty from the short enrollment window. Separate later iterates that used the new default from the original writer assignment.

## Role

- advice

## Scheduled

- 2026-12-26 - retrospective (two weeks after `m-backup-writer` started; mature 7-day escape window from 2026-12-12)

## Related

- [Routing evidence archive](https://github.com/kixel-ai/quest/blob/00ccce59737cbe982152be3e9d2916aebf9520eb/quest/m1/routing-evidence/README.md#L245-L310) - earlier audit and primary metrics
- [Read out pre-start quest advice A/B](/quest/m1/plan-advice-readout.md) - sibling active pre-start advice A/B readout
- [Model check](/quest/m1/model-check.md) - owns `packages/cli/src/models.ts` tables
