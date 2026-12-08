# [S] Cover emitted wire enum values in server-skew

## Goal

Extend `server-skew` (`packages/server/test/wire.ts` and `packages/server/test/skew.test.ts`) to run per-value payload variants for every emitted wire enum and literal-union value through both trees' real parsers with an `Unsent`-style exclusion for server-first added and sender-retired values, without Cartesian blowup or breaking `packages/server/test/e2e.test.ts`.

Non-goals: comparing raw exported enum sets across trees (which would reject legitimate server-first enum additions) or changing `packages/server/scripts/skew.ts`'s `load()` contract across merge bases.

## Plan

Decided 2026-12-08 (maintainer, `/quest-run`): use two-way per-value payload variants with an `Unsent`-style exclusion for expand-before-contract rollout (rejected: comparing raw exported enum sets, which would reject legitimate server-first additions).

- Separate `CANONICAL` (for `packages/server/test/e2e.test.ts`, which asserts exact ClickHouse row sets) from `PAYLOADS` (canonical payloads plus per-value enum variants) so `packages/server/scripts/skew.ts`'s `load()` contract stays unchanged across merge bases.
- Cover all `oneOf` enum and literal-union sets across the 9 endpoints in `packages/server/src/wire.ts` using per-value payload variants (varying one enum field at a time to avoid Cartesian blowup), with type-level exhaustiveness and an `Unsent`-style exclusion for server-first added and sender-retired values.
- Respect cross-field parser invariants when building variants, including `packages/core/src/core/record.ts:285-286` (`waits[].until` paired with `kind`) and `packages/core/src/core/reviews.ts:364-367` (`passed with no local reviewer` paired with `risk.tier === "low"` and zero non-shadow rounds).
- Add `packages/server/test/skew.test.ts` controls for server-only enum expansion (passes when marked unsent), premature sender emission of a new enum value (fails against base), and retiring an enum value still emitted by base (fails against base).
- Verification: `just check` and `just test` (including `packages/server/test/skew.test.ts`, `packages/server/test/e2e.test.ts`, and `server-skew`) pass.

## Closes

- [#1670](https://github.com/kixel-ai/quest/issues/1670)
