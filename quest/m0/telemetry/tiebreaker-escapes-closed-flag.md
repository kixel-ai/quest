# [S] Record closed boolean on PostedRuling so ui_tiebreaker_escapes counts only closed dismissals

## Goal

Add `closed?: boolean` to `PostedRuling` (`packages/core/src/core/reviews.ts` and `packages/core/src/core/forge.ts`, listed under `Unsent.reviews` in `packages/server/test/wire.ts` until [post-review-disputes.md](/quest/m0/telemetry/post-review-disputes.md) starts emitting disputes) and update ClickHouse's `ui_tiebreaker_escapes` view so it counts only tiebreaker dismissals with `closed = true` (excluding advisory high-severity dismissals handed back to the maintainer), without reimplementing severity policy in SQL.

Non-goals: adding a new ClickHouse table column (disputes are stored in JSON), emitting disputes in this PR (owned by [post-review-disputes.md](/quest/m0/telemetry/post-review-disputes.md), which requires this quest so every posted dispute carries `closed` from day 1), or keeping a long-lived historical-row compatibility shim (no CLI posts disputes yet; `closed?: boolean` under `Unsent.reviews` exists strictly to satisfy `server-skew` expand-before-contract against the merge base's `CANONICAL.reviews`).

## Plan

Decided 2026-12-10 (maintainer, `/quest-import` of [#1750](https://github.com/kixel-ai/quest/issues/1750)), moved to `m0/telemetry/` as a prerequisite of [post-review-disputes.md](/quest/m0/telemetry/post-review-disputes.md) so zero dismissals are ever posted without `closed`:

- ✅ Add `closed` to `PostedRuling` (expand server parsers/views first under `Unsent.reviews`, deploy `packages/server`, then have `post-review-disputes.md` unconditionally emit `closed` from `ruled()` from the first dispute) so SQL records what the CLI actually closed rather than joining `review_findings` to reimplement today's severity policy (rejected: SQL join against `review_findings` on `severity = 'medium'`; closing until `post-review-disputes.md` ships).

Implementation design (`packages/core/src/core/reviews.ts`, `packages/core/src/core/forge.ts`, `packages/server/migrations/`, `packages/server/test/`):

1. **Expand schema & server view before any CLI emits disputes:**
   - Add `closed?: boolean` to `PostedRuling` in `packages/core/src/core/reviews.ts` and `packages/core/src/core/forge.ts` (keeping `exact(...)` validation intact) and list `"closed"` under `Unsent.reviews` in `packages/server/test/wire.ts` so `server-skew` passes cleanly against the base revision while no CLI emits disputes yet.
   - Update `ui_tiebreaker_escapes` in a new ClickHouse migration so only dismissals with `closed = true` enter the numerator and denominator (excluding `closed = false` and any missing `closed`).
   - Add server tests in `packages/server/test/schema.test.ts` with three fixtures: a reversible medium dismissal with `closed: true`, a reversible high dismissal with `closed: false`, and a ruling with `closed` omitted, asserting only the first enters `ui_tiebreaker_escapes`.
2. **Handoff to dispute sender:**
   - Once this quest merges and `packages/server` deploys to production, [post-review-disputes.md](/quest/m0/telemetry/post-review-disputes.md) removes `"closed"` from `Unsent.reviews` and unconditionally populates `closed` from `ruled()` (`packages/cli/src/tiebreak.ts:321-339`) on every posted ruling from the very first dispute.

## Closes

- [#1750](https://github.com/kixel-ai/quest/issues/1750)
