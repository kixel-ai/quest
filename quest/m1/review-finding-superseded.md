# [S] Record superseded outcomes for carried-open and reset reviewer findings

## Goal

Every posted `quest review` finding across multi-round reviews and session resets (`--new` or cross-host restarts) receives a terminal disposition in `finding_outcomes` so carried-open findings are never orphaned in `review_findings` and reviewer ROI metrics stay accurate.

Non-goals: backfilling historical pre-`notes` PRs or inferring `fixed` merely because a PR merged.

## Plan

Decided 2026-12-02 (maintainer, `/quest-import` of [kixel-ai/quest#1200](https://github.com/kixel-ai/quest/issues/1200)): ✅ add a `superseded` disposition to `SETTLED` / `finding_outcomes` (rejected: linking carried findings to one canonical finding ID across rounds, which requires cross-round identity matching and larger schema/CLI changes).

Introduced by [kixel-ai/quest#931](https://github.com/kixel-ai/quest/pull/931): `settledOutcomes()` in `packages/cli/src/review.ts` skips `disposition === "open"`. When round 1 raises finding #1, round 2 marks it `open` and re-emits it as `(round=2, finding=1)`, and round 3 marks round 2's copy `fixed`, round 1's `review_findings` row never gets a `finding_outcomes` row (whereas local `tallies` explicitly decrements the raiser's open count). Starting fresh with `--new` or switching hosts (`prior === undefined`) similarly leaves prior rounds' findings with no outcome.

- Extend `SETTLED` in `packages/core/src/core/reviews.ts` (and ClickHouse `finding_outcomes` validation/views where outcomes are filtered, including `v_reviewer_roi` in `packages/server/migrations/0006_views.sql` and `packages/cli/src/usage.ts`) to recognize `superseded`.
- Update `settledOutcomes()` in `packages/cli/src/review.ts` so when a later round re-evaluates a prior finding as `open` (carrying it forward as a new round's finding), the prior round's finding records `superseded` instead of being omitted.
- When `--new` or a cross-host reset starts a new review chain on a PR whose prior recorded findings on the same seat remain unsettled, record `superseded` for those replaced prior findings rather than leaving them open forever.
- Update reviewer ROI and precision queries/readers so `superseded` findings are excluded from both numerator and denominator (no double-counting carried findings), while keeping genuinely unobserved/open findings visible separately and never inferring `fixed` from merge.

Tests: unit and integration tests for multi-round review where a finding stays `open` in round 2 and is `fixed` in round 3 (round 1 records `superseded`, round 2 records `fixed`, ROI counts the finding once); `--new` reset records `superseded` on prior open findings; parser and ClickHouse views accept `superseded` and exclude it from precision denominators.

## Closes

- [#1200](https://github.com/kixel-ai/quest/issues/1200)

## Related

- [Quest usage reads posted reviews](/quest/m0/telemetry/usage-reviews.md) - consumes posted `review_findings` and `finding_outcomes`
- [Routing view](/quest/m0/insight/routing-view.md) - computes reviewer precision and ROI from settled finding outcomes
