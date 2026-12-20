# [S] Delete oversized changed-line review bump

## Goal

Remove `packages/cli/src/oversized.ts` and the `>300`/`>800` changed-line review size bump from `quest review` and `quest advise`, leaving quest/PR size and `floorPlanned` (`max` of planned quest sizes) as the sole review-level inputs.

Non-goals: changing `floorPlanned` or per-size review model ladders (owned by [model-check.md](/quest/m1/model-check.md)).

## Plan

Decided 2026-12-20 (maintainer, `/quest-plan`): ✅ Delete `packages/cli/src/oversized.ts` and remove the `>300`/`>800` changed-line review size bump entirely — line count is a poor metric (rejected: keeping `oversized.ts`; exempting only pure `quest/` diffs).

1. Delete `packages/cli/src/oversized.ts` and `test/review-oversized.test.ts`.
2. Remove `raiseOversized` imports and calls in `packages/cli/src/review.ts` (keep `floorPlanned`) and `packages/cli/src/advise.ts`.
3. Update the `quest review` and `quest advise` `--help` descriptions in `packages/cli/src/main.ts` and the matching `README.md` documentation to drop references to oversized-diff bumps (keep `planned quests`).
4. Drop `oversized.ts` from the planned `review/` module list in [cli-modules-and-assets.md](/quest/m1/restructure/cli-modules-and-assets.md).
5. Note overlap with open PR `#2295` (`packages/cli/src/review.ts`, `packages/cli/src/main.ts`): reconcile cleanly if it lands first.

## Related

- [Split CLI modules and assets](/quest/m1/restructure/cli-modules-and-assets.md) - remove `oversized.ts` from its planned `review/` module list
- [Cut quest-import cost via routing, handoff, and batching](/quest/m0/quest-import-routing-and-batching.md) - sibling quest reducing multi-quest PR review inflation
