# [S] Compare runaway sessions per role and label quest status output

## Goal

`quest status` output labels the fleet count and the this-session notice unambiguously, and each role is compared with its own cost baseline.

Non-goals: folding into the unmatched review spend audit ([spend-tail-and-unmatched-reviews.md](/quest/m1/spend-tail-and-unmatched-reviews.md)) or changing resumed-session deduplication (dedup-resumed-sessions.md).

## Plan

Maintainer: ✅ label the fleet runaway count and this-session rotate notice unambiguously in quest status, and compare each role against its own cost baseline (rejected: wording-only fix keeping one shared cost threshold; closing as misreading).

Decided 2026-12-22 (afk, /quest-afk): ✅ 28-day per-role window with 50-sample floor (rejected: 7-day per-role window with 28-day fallback; 7-day per-role window with 20-sample floor)

Culprit PRs: [PR 2264](https://github.com/kixel-ai/quest/pull/2264) (`917e3a50f52`) introduced the shared `runawaySessions` cost `p98` check and `quest status` output; [PR 2295](https://github.com/kixel-ai/quest/pull/2295) (`fc90bfc27cf`) wired the Stop-hook rotation notice to the same check.

Observed behavior:
- `packages/server/src/health.ts` (`runawaySessions`) computes one shared `quantileExactInclusiveOrNull(0.98)(cost)` across `coordinating`, `planning`, `implementing`, and `interactive` over a 7-day baseline (`>= 50` samples). Because `coordinating` sessions naturally cost more than `implementing` sessions, 6 of 41 `coordinating` sessions (15%) in the last 7 days crossed the shared threshold vs ~2% of `implementing` sessions, and 41 samples sits below the current 50-sample floor.
- `packages/cli/src/status.ts` (`runawayStatusLine`, `runawayRotationLine`) prints `runaway-sessions <N>` for the fleet count and `runaway-sessions rotate` for the invoking session (`packages/cli/src/main.ts`), which agents conflate.

Implementation plan:
- `packages/server/src/health.ts`: group the `runawaySessions` baseline query by `role` (`coordinating`, `planning`, `implementing`, `interactive`) over a 28-day window with a 50-sample floor per role (one `GROUP BY role` query; skip roles with fewer than 50 samples in 28 days), and flag each recent 1-hour session only against its own role's `p98` threshold. Replace `RunawaySessions.thresholds: { costUsd: number | null }` with per-role thresholds (`thresholds: Record<string, { costUsd: number | null; sampleCount: number }>`) and attach `thresholdUsd` to each flagged `RunawaySession`.
- `packages/server/dashboards/ui/dashboard.js`: update the Overview runaway alert and Spend runaway table to show each flagged session's role `p98` threshold rather than one global `thresholds.costUsd`.
- `packages/cli/src/status.ts`, `packages/cli/src/main.ts`, `packages/cli/src/hooks.ts`, and `README.md`: replace `runaway-sessions <N>` and `runaway-sessions rotate` with distinct, unambiguous plain-output lines (`fleet-runaway-sessions <N>` for the fleet count and `this-session-runaway rotate` for the invoking flagged session), and update `RUNAWAY_ROTATION_NOTICE`, `quest status --help`, and the `README.md` status table to reflect per-role `p98` baselines and the new line names.
- Verification: update and add unit tests in `packages/server/test/health.test.ts` (distinct role distributions proving a high-baseline `coordinating` session is not flagged by `implementing` spend, plus skipping roles with fewer than 50 samples in the 28-day window), `packages/server/test/dashboard-pending.test.js`, `test/status.test.ts`, and `test/hooks.test.ts`.

## Closes

- [#2307](https://github.com/kixel-ai/quest/issues/2307)

## Related

- [Rerun the unmatched review spend audit after cross-check relabeling](/quest/m1/spend-tail-and-unmatched-reviews.md) - owns the 7-day post-fix unmatched review spend audit
