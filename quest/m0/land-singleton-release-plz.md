# [S] Land release-plz PRs as singletons in quest-land

## Goal

Match `release-plz-*` and `release-plz/*` head branches directly in `quest-land` (with no new `quest.toml` config) and land them as singleton candidates before assembling multi-PR batches so GitHub's `commits/{sha}/pulls` associates each release commit with its own PR, while keeping atomic multi-PR batches and all existing head-lease, rollback, and fail-closed checks for ordinary PRs.

## Plan

Decided 2026-12-18 (maintainer, `/quest-import` of [#2191](https://github.com/kixel-ai/quest/issues/2191)):

- ✅ Match `release-plz-*` and `release-plz/*` head branches directly in `quest-land` with no new `quest.toml` config (rejected: adding a `singleton_branches` manifest config, advancing the base per member, closing).

Implementation notes:

- In `packages/land/src/land-queue.ts` (before candidate assembly in the pick-selection step around `eligible.slice(0, queue.batch)`), identify picks whose head branch matches `release-plz-*` or `release-plz/*` and assemble them as 1-member candidates without merging them into a multi-PR batch, preserving pick order (a release pick at the front lands alone; ordinary picks ahead of a release pick batch only up to it, never across it into the same candidate).
- Preserve all existing atomic multi-PR batching for ordinary PRs, bisection for failed multi-PR batches, head-branch lease checks (`#2185`), rollback if the base push fails, and fail-closed behavior if a dependency prevents a standalone candidate.
- Add tests in `packages/land/test/` (e.g. `land-queue-heads.test.ts` or `land-queue-1.test.ts`) exercising a `release-plz-*` and `release-plz/*` PR picked first, picked after ordinary PRs, picked alone, and confirming ordinary PRs still batch normally with head leases and rollback intact.

## Closes

- [#2191](https://github.com/kixel-ai/quest/issues/2191)

## Related

- [kixel-ai/rind#2201](https://github.com/kixel-ai/rind/issues/2201) - downstream release provenance issue affected by batched commit-to-PR attribution
