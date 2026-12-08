# [XS] Drop server-skew's bootstrap skip for merge bases without wire modules

## Goal

Remove `server-skew`'s temporary `hasWire` bootstrap skip in `packages/server/scripts/check-skew.ts` and `packages/server/scripts/skew.ts` now that [kixel-ai/quest#1653](https://github.com/kixel-ai/quest/pull/1653) has landed on `main`, so any missing, moved, or deleted base-side or head-side wire module fails loud with a distinct error.

Non-goals: changing the two-direction ingest wire skew rules themselves or handling pre-#1653 merge bases silently (older branches should merge `main`).

## Plan

`packages/server/scripts/check-skew.ts` currently exits 0 when `hasWire(root, sha)` is false, which existed only while PR #1653 was landing before `packages/server/src/wire.ts` and `packages/server/test/wire.ts` existed on `main`. Keeping that skip lets a PR that moves or deletes a wire module pass `server-skew` silently.

- Delete `hasWire` from `packages/server/scripts/skew.ts` and its early exit in `packages/server/scripts/check-skew.ts`.
- Keep missing wire-module errors distinct from a missing merge base or a module that exists but fails to load against the checkout's dependencies.
- Cover a normal post-#1653 merge base, a missing base-side wire module, and a missing or renamed head-side wire module in `packages/server/test/skew.test.ts` so none can pass silently.
- Verification: `just check` and `just test` pass (including `server-skew`).

## Closes

- [#1661](https://github.com/kixel-ai/quest/issues/1661)
