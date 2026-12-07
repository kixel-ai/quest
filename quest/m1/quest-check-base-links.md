# [S] Auto-heal dangling prose links to base-deleted quests in edit.ts and merge queues

## Goal

Stop quest deletions on the base branch from ejecting unrelated code PRs from the merge queue by extending `remove()` in `packages/core/src/core/edit.ts` to safely unlink inline prose markdown links to quests deleted in git history (so `quest check --fix`, `land.ts`'s Git-object-safe `prune()`, and any hosted queue pruner all inherit it), and by adding a targeted Git-object repair path in `quest land` when GitHub's native merge queue fails solely on base-deleted quest links after a clean auto-merge.

Non-goals: weakening `quest check` on newly written or misspelled links that never existed on the base, running `quest check --fix` over a checkout worktree inside `land.ts` (avoiding symlink writes and unrelated heading rewrites), or relaxing link checks on active quests.

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` after observing an unrelated code PR ejected from the merge queue when another PR deleted a quest referenced by an inline markdown link in an untouched quest file, while keeping 2-seat cross-family review intact per [two cross-family seats](https://github.com/kixel-ai/quest/pull/1441)):

- ✅ Extend `packages/core/src/core/edit.ts`'s `remove()` to handle prose links targeting quests deleted in git history and share it across `quest check --fix`, `land.ts`'s Git-object `prune()`, hosted queue pruners, and a targeted GitHub-queue repair path (rejected: scoping `quest check --base` to ignore untouched files without fixing them; running `quest check --fix` in a checkout inside `land.ts`).

Implementation notes:

1. **Prose-safe `remove()` in `packages/core/src/core/edit.ts`:**
   - `remove()` currently drops list entries in every `LIST_SECTIONS` section except `Parked` (`rules.ts:70`) whose target quest was deleted in git history; both `quest check --fix` (`move.ts`) and `land.ts`'s `prune()` (`land.ts:589`, which operates purely on regular Git blobs and `update-index` with no symlink risk) call it.
   - Extend `remove()` to also rewrite inline markdown links `[label](/quest/deleted.md)` inside prose sections (`## Goal`, `## Plan`, etc.) to plain `label` when the target matches the deleted-quest predicate, preserving readable prose while never touching links whose target never existed in git history (so typos and new mistakes still fail `quest check`).
   - Because `land.ts:589`'s `prune()` and any hosted Kixel queue pruner share `edit.ts`'s `remove()`, they inherit symlink-safe Git-object prose-link repair automatically with no extra checkout worktree step.
2. **GitHub native merge-queue clean-merge path (`packages/cli/src/land-watch-fix.ts`):**
   - On GitHub's native merge queue, a PR can merge cleanly with `base` (skipping `mergeBase()`'s conflict path) and then fail `quest check` in CI solely because a sibling deleted a linked quest.
   - Before spawning an LLM fixer on a `quest check` link failure, run `land.ts`'s Git-object `prune()` against `base` + `head` (regular Git blobs only, never following symlinks); if that resolves the dangling base-deleted link cleanly, commit/push the pruned base merge without burning an LLM fixer round.
3. **Tests:**
   - Add tests in `test/move.test.ts` and `test/land-fixer.test.ts` verifying prose link unlinking for base-deleted quests, strict failure preserved for nonexistent/typo targets, symlink safety in Git-object `prune()`, and deterministic repair on GitHub's clean-merge failed-check path.
