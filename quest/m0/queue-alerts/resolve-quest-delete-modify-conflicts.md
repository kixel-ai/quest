# [M] Resolve link-only quest delete/modify conflicts in quest-land

## Goal

Stop bulk quest prunes and parallel quest edits from dropping PRs out of the merge queue by mechanically resolving git delete/modify (`DU`/`UD`) conflicts under `quest/` during recovery (`mergeBase()` via opt-in `MergeWorktree.merge()`) when the surviving side's edits from the merge base are strictly `## Required` / `## Related` link changes, then pruning dangling links and gating acceptance on `repaired()`.

Non-goals: silently dropping substantive `## Goal`, `## Plan`, `## Waiting`, `## Closes`, title, or prose edits when the other side deleted a quest file; resolving conflicts outside `quest/`; or changing `quest resolve`'s 3-way line-merge behavior for modify/modify conflicts.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after `moq-dev/moq#13885` pruned 254 quest files and dropped four queued PRs in 21 seconds, tripping the alert storm cap even though each conflicted file only had link-list edits against a deletion):
- ✅ Auto-resolve link-only delete/modify `quest/` conflicts in `MergeWorktree.merge()` (rejected: spiking first in a throwaway worktree, keeping the current merge driver unchanged).

Implementation:

- **Pure link-only edit predicate (`packages/core/src/merge.ts`)**:
  - Export a helper (e.g., `isLinkOnlyQuestEdit(path: string, base: string, modified: string): boolean`) built on `parse()` from `packages/core/src/doc.ts`.
  - Strip only `Required` and `Related` sections (explicitly **not** `Closes`, `Waiting`, `Goal`, `Plan`, `Role`, `Hosts`, `Scheduled`, or headings/title) from both `base` and `modified`, normalizing blank-line gaps left where an emptied `Required`/`Related` heading was removed (matching `dropEmptyRequired` in `packages/core/src/merge.ts`).
  - Return `true` iff both documents parse cleanly and every remaining line outside `Required` and `Related` is identical (so any change to `## Closes`, `## Goal`, `## Plan`, `## Waiting`, title, or prose returns `false` and stays a manual conflict).
- **Opt-in delete/modify settlement for recovery (`packages/land/src/land.ts`, `packages/land/src/land-recovery.ts`, `packages/land/src/land-generated.ts`)**:
  - Make delete/modify settlement opt-in on `MergeWorktree.merge()` (e.g., `recovery?: { settle?: (dir: string) => boolean; settleDeleted?: boolean }`), enabled only by `mergeBase()` (the recovery path) and **left off** for `land-queue.ts`'s `assemble()` and `preflight()`. Keeping it off in `assemble()` and `preflight()` ensures queue batching never pushes an unverified tree without running `repaired()`, and `preflight()` still drops conflicting picks with pending checks so recovery can push the base merge and trigger GitHub's required PR checks instead of leaving the pick waiting forever.
  - When `recovery?.settleDeleted` is enabled and `git merge --no-ff --no-commit` exits `1`, inspect unmerged index entries (`git ls-files -u -z`) before bailing out with `merge_conflict`.
  - Check whether **every** unmerged path satisfies `isQuest(path)` and is a pure regular-file delete/modify conflict (stage `1` base entry present, exactly one of stage `2` or stage `3` present, neither a symlink `120000` nor submodule `160000`).
  - For each such path, read stage `1` (base) and stage `2`/`3` (modified) blobs via `git cat-file -p <oid>` and call `isLinkOnlyQuestEdit(path, baseText, modifiedText)`.
  - If all conflicted paths pass, resolve them by keeping the deletion (`git rm --force --quiet -- <paths>`), record them in the returned `Pruned` metadata (e.g., `settledDeleted: string[]`), and proceed to `prune()` so remaining dangling links across the tree (and emptied grouping epics when `this.epics`) are cleaned up.
  - If any conflicted path is outside `quest/`, is not a pure delete/modify conflict, or fails `isLinkOnlyQuestEdit`, leave the merge conflicted and fall through to `recovery?.settle` / `{ reason: "merge_conflict" }`.
  - Gate **every** `mergeBase()` caller in `packages/land/src/land-recovery.ts` on `repaired(root, base.sha, tree)` whenever `settledDeleted.length > 0` — both the direct `mergeBase()` branch (including `settledDeleted.length` in `edited`) and the `generation()` branch (propagating `settledDeleted` from `packages/land/src/land-generated.ts` and running `repaired()` whenever `pass.emptied.length > 0 || pass.settledDeleted.length > 0`).
- **Tests (`packages/core/test/merge.test.ts`, `packages/land/test/`)**:
  - Unit tests for `isLinkOnlyQuestEdit`: `## Required` / `## Related` edits and heading removal return `true`; edits to `## Goal`, `## Plan`, `## Waiting`, `## Closes`, title, or prose return `false`.
  - `MergeWorktree` / `mergeBase` / `land-queue` tests covering: base deletes a quest while PR edits `## Required`/`## Related` inside it (reproducing `moq-dev/moq#13892`, `#13872`, `#13869`, `#13595`); PR deletes its finished quest while base prunes a `## Required`/`## Related` link inside it; base deletes a quest while PR edits `## Goal`, `## Plan`, or `## Closes` (stays `merge_conflict`); mixed `quest/` delete/modify + non-quest conflict (stays `merge_conflict`); base deletes an epic `README.md` while PR adds a child under it and edits only the README's `## Related` (`repaired()` rejects the broken tree); and `preflight()` still drops a waiting pick with pending checks that hits a delete/modify quest conflict (beside `packages/land/test/land-queue-1.test.ts:607`) so recovery pushes the base merge.
