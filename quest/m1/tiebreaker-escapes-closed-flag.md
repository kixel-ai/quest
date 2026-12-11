# [S] Record closed boolean on PostedRuling so ui_tiebreaker_escapes counts only closed dismissals

## Goal

Add an optional `closed: boolean` field to `PostedRuling` (`packages/core/src/core/reviews.ts`) via expand-before-contract so `ui_tiebreaker_escapes` counts only tiebreaker dismissals that the CLI's `ruled()` actually closed (excluding advisory high-severity dismissals handed back to the maintainer), without reimplementing severity policy in SQL.

Non-goals: rewriting historical dispute rows lacking `closed`, adding a new ClickHouse table column (disputes are stored in JSON), or emitting disputes before `quest/m0/telemetry/post-review-disputes.md` lands.

## Plan

Decided 2026-12-10 (maintainer, `/quest-import` of [#1750](https://github.com/kixel-ai/quest/issues/1750)):

- ✅ Add optional `closed: boolean` to `PostedRuling` (expand server parsers/views first, then emit `closed` from CLI's `ruled()`) so SQL records what the CLI actually closed rather than joining `review_findings` to reimplement today's severity policy (rejected: SQL join against `review_findings` on `severity = 'medium'`; closing until `post-review-disputes.md` ships).

Implementation design (`packages/core/src/core/reviews.ts`, `packages/cli/src/tiebreak.ts`, `packages/cli/src/review-record.ts`, `packages/server/migrations/`, `packages/server/test/`):

1. **Expand schema & server view first:**
   - Add optional `closed?: boolean` to `PostedRuling` in `packages/core/src/core/reviews.ts` (preserving `exact(...)` validation for both old and new payloads).
   - Update `ui_tiebreaker_escapes` in a new ClickHouse migration so only dismissals with `closed = true` enter the numerator and denominator (treating missing `closed` as unknown/excluded rather than an automatic closed dismissal).
   - Add server tests in `packages/server/test/schema.test.ts` with three fixtures: a reversible medium dismissal with `closed: true`, a reversible high dismissal with `closed: false`, and a legacy dismissal with `closed` omitted — asserting only the first enters `ui_tiebreaker_escapes`.
2. **Emit from CLI:**
   - Populate `closed` from `ruled()` (`packages/cli/src/tiebreak.ts:321-339`) when building posted disputes (coordinating cleanly with [Post review disputes](/quest/m0/telemetry/post-review-disputes.md) and `packages/server/scripts/check-skew.ts`).

## Related

- [Post review disputes](/quest/m0/telemetry/post-review-disputes.md) - emits posted disputes from the CLI

## Closes

- [#1750](https://github.com/kixel-ai/quest/issues/1750)
