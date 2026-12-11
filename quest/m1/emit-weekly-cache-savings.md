# [XS] Emit weekly cache-savings records once deployed server accepts weekly tier

## Goal

Remove the temporary `weekly`-tier guard in `quest test` (`packages/cli/src/test.ts`, `packages/cli/src/main.ts`) and `packages/server/test/wire.ts` once the live `kixel.quest` ingest server runs PR `#1770` and accepts `cacheSavings.tier = "weekly"`, so weekly tier runs emit cache-savings telemetry like every other tier.

Non-goals: changing server ingest validation (already landed in `#1770`).

## Plan

Triaged 2026-12-10 (`/quest-import` of [#1772](https://github.com/kixel-ai/quest/issues/1772)):

- Drop the `options.tier === "weekly"` skip in `packages/cli/src/test.ts` (`logSavings`, line 519), update `packages/cli/src/main.ts:447` help text, remove `"host-metrics": "cacheSavings.tier=weekly"` from `Unemitted` in `packages/server/test/wire.ts:35`, add `weekly: null` to `ENUMS["host-metrics"]["cacheSavings.tier"]`, and verify `packages/server/scripts/check-skew.ts` passes.

## Waiting

- kixel-ai/dotfiles: deploy `kixel-quest-server` at or after [kixel-ai/quest#1770](https://github.com/kixel-ai/quest/pull/1770) (`b6f5362be5da`) so live `/ingest/host-metrics` accepts `cacheSavings.tier = "weekly"`. Verify by checking the deployed server's pinned `quest` revision in host config or running `packages/server/scripts/check-skew.ts` against the live base.

## Closes

- [#1772](https://github.com/kixel-ai/quest/issues/1772)
