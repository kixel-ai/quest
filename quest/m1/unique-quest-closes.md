# [S] Enforce unique ## Closes across quests so split issues close only on final completion

## Goal

`quest check` refuses duplicate issue links under `## Closes` across the quest tree, and `quest merge` / `assets/AGENTS.md` ensure PR closing keywords are emitted only when the PR deletes the quest carrying `## Closes`, so a GitHub issue split across multiple quests never closes prematurely when the first PR lands.

Non-goals: building a post-merge issue-closing daemon in `quest land` or changing GitHub's native auto-close behavior on non-quest PRs.

## Plan

Decided 2026-12-02 (maintainer, `/quest-import` of [kixel-ai/quest#1210](https://github.com/kixel-ai/quest/issues/1210)): ✅ enforce unique `## Closes` in `quest check` plus a `quest merge` / workflow guard (rejected: dropping PR closing keywords and having `quest land` close issues post-merge, which adds daemon GitHub-write machinery and fails on repos not running `quest land`).

Cause: `assets/AGENTS.md` unconditionally tells agents to add PR closing keywords for `## Closes` issues, while `packages/core/src/core/rules.ts` allows multiple quests to list the same issue under `## Closes` and nothing checks whether a PR is actually deleting that quest (vs rewriting it for partial progress).

- Update `packages/core/src/core/rules.ts` (`quest check`) to normalize issue links under `## Closes` across all quests in the tree and report an error when the same issue appears under `## Closes` in more than one quest (telling the author to keep `## Closes` on the epic `README.md` or final quest and use `## Related` on siblings).
- Update `assets/AGENTS.md` (Execution) and `assets/skills/import.md` to state the unique-`## Closes` rule: put `## Closes` on at most one quest (epic `README.md` or final quest in a `Required` chain; `## Related` on others), preserve `## Closes` whenever moving a quest, and include GitHub closing keywords in the PR body only when the PR deletes that quest.
- Update `quest merge` / landing checks (`packages/cli/src/hold.ts` and `packages/cli/src/landed.ts`) to **refuse** (never merely warn) if a PR body contains a GitHub closing keyword (`Closes`/`Fixes`/`Resolves`) for an issue whose owning `## Closes` quest on the base survives in the landing tree (including unchanged, edited to drop `## Closes`, renamed via Git rename detection, or paired by filename), OR when the PR deletes the owning quest and adds an unpaired quest file that references the issue (under `## Closes` or a link to it) or resembles the deleted quest by content (catching heavily rewritten moves below Git's rename similarity threshold while still allowing deleting the owning quest alongside an unrelated new quest or recurring next-run stub), OR if any surviving quest in the landing tree still lists that issue under `## Closes`.

Tests: `quest check` fails when two quests list the same GitHub issue URL under `## Closes` (even with different link text) and passes when one uses `## Closes` and the sibling uses `## Related`; landing/merge check refuses a PR whose body closes an issue whose base owning quest survives in the landing tree (unchanged, edited to drop `## Closes`, renamed, or moved with a heavy rewrite that references the issue or resembles the deleted quest) or when any surviving quest lists it under `## Closes`, and passes when the PR deletes the owning quest (including alongside an unrelated new quest or recurring stub that does not reference or resemble it) with no other quest listing the issue.

## Closes

- [#1210](https://github.com/kixel-ai/quest/issues/1210)
