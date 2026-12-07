# [S] Auto-heal dangling links to base-deleted quests on merge and check --fix

## Goal

Stop quest deletions on the base branch from ejecting unrelated code PRs from the merge queue by extending `quest check --fix` to safely unlink dead markdown links to quests deleted in git history even inside prose (not only `Required`/`Related`/`Closes`), and by running `quest check --fix` automatically during `quest land`'s base-merge step.

Non-goals: weakening `quest check` on newly written or misspelled links that never existed on the base, or relaxing link checks on active quests.

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` after observing an unrelated code PR ejected from the merge queue when another PR deleted a quest referenced by an inline markdown link in an untouched quest file, while keeping 2-seat cross-family review intact per [two cross-family seats](https://github.com/kixel-ai/quest/pull/1441)):

- ✅ Extend `quest check --fix` to handle prose links targeting quests deleted in git history and invoke `quest check --fix` automatically in `quest land`'s base-merge path (rejected: scoping `quest check --base` to ignore untouched files without fixing them; leaving prose links to fail the merge queue).

Implementation notes:

1. **Prose-safe `quest check --fix` (`packages/cli/src/move.ts`, `packages/core/src/core/edit.ts`):**
   - `fixLinks` currently removes list items under `Required`, `Related`, and `Closes` whose target quest was deleted in git history.
   - Extend it to also rewrite inline markdown links `[label](/quest/...)` in other sections (e.g., `## Goal`, `## Plan`) when the target quest was deleted (not renamed) in git history, replacing `[label](/quest/deleted.md)` with plain `label` (preserving readable text without leaving a broken link). Never touch links whose target never existed in git history, so typos and mistakes still fail `quest check`.
2. **Automatic base-merge healing in `quest land` (`packages/cli/src/land.ts`, `packages/cli/src/land-watch-fix.ts`):**
   - When `quest land` merges the base branch into a PR (or runs its conflict/base merge driver), run `quest check --fix` if `quest/` exists and include any cleaned base-deleted links in the base-merge commit so the PR does not get ejected solely for a sibling PR's quest deletion.
3. **Tests:**
   - Add tests in `test/move.test.ts` and `test/land-fixer.test.ts` verifying prose link unlinking for base-deleted quests, strict failure preserved for nonexistent/typo targets, and automatic healing during `quest land`'s base merge.
