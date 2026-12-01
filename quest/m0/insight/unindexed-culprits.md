# [S] Breakages keep the merge metadata of culprits the index never saw close

## Goal

A breakage whose culprit merged before Kixel Quest indexed its repository, so it has no `closed_pulls` row, still shows the culprit's merge time, tier, and size on `/factory` and in the breakages view, instead of "merge time unknown".

## Plan

Found in review of [kixel-ai/quest#1131](https://github.com/kixel-ai/quest/pull/1131), which stopped the host sender's breakage uploads. Those uploads were the only source of a breakage's culprit record (`f.record` in `breakages()` in `packages/web/src/records.ts`). The index's own row (`breakagesOf` in `packages/web/src/caused.ts`) stores only the culprit's number.

- When `#closed` in `packages/web/src/repository.ts` indexes a merged fix, read each named culprit that has no `closed_pulls` row from GitHub through the same paced client. Record it as a closed row, or put its merge metadata on the breakage.
- A culprit link to no PR is left out, as the host did.

Tests: a fix naming a culprit with no closed row records that culprit's merge time, tier, and size; a culprit already indexed is not read again.
