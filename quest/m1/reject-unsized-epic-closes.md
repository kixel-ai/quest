# [XS] Reject ## Closes on unsized epic READMEs

## Goal

`quest check` rejects `## Closes` on an unsized epic README, so an emptied epic can never strand an issue.

## Plan

- Maintainer (2026-12-24): ✅ Plan [XS] so quest check rejects `## Closes` on an unsized epic README (rejected: `[S]` `quest-land` auto-closing emptied unsized epic README issues; closing as invalid layout).

Implementation:

- In `packages/core/src/rules.ts` (`uniqueCloses` at lines 118-137 or `headings`), emit a finding when an unsized epic `README.md` (`isEpic(docs, doc) && size(doc) === null`) contains a `## Closes` section, directing the author to keep `## Closes` on a sized epic `README.md` or the final quest (matching the ownership rule in `packages/cli/assets/AGENTS.md:78`).
- Keep `"Closes"` in `OBLIGATIONS` in `packages/core/src/edit.ts:189-234` (`emptiedEpics`) as defense-in-depth, and add unit tests in `packages/core/test/` verifying `check` rejects `## Closes` on unsized epic READMEs while still allowing it on sized epic READMEs and quests.
- Rollout: `kixel-ai/quest` and `moq-dev/moq` have no unsized epic READMEs with `## Closes`, but some pinned downstream repositories currently do; clean up any downstream unsized epic READMEs carrying `## Closes` (move to the final quest or size the README) before bumping their `quest` pin.

## Closes

- [#2432](https://github.com/kixel-ai/quest/issues/2432)

## Related

- [Retire quest implementer, relax question hooks, and guard CLI/doc and issue drift](/quest/m1/cli-hooks-drift-and-orphan-guards.md) - sibling issue-ownership checks
