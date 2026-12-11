# [S] Let quest start claim a quest for a non-default base branch

## Goal

Add an explicit `--base <branch>` option to `quest start` so release backports and `stable`-targeted quests evaluate readiness and keep their single `quest/<path>` claim identity against the default branch's quest tree while basing the empty claim commit, draft PR, `--release` check, and `staleLocal` cleanup on the selected upstream target branch.

Non-goals: allowing the same quest to be claimed concurrently on two different base branches, merging the default branch into the target release/stable branch, or changing default behavior when `--base` is omitted.

## Plan

Triaged 2026-12-10 (`/quest-import` of [#1756](https://github.com/kixel-ai/quest/issues/1756)):

1. **CLI & claim acquisition (`packages/cli/src/main.ts`, `packages/cli/src/claims.ts`, `packages/cli/src/start.ts`):**
   - Add `--base <branch>` to `quest start` (failing loud if `refs/remotes/<remote>/<base>` does not exist).
   - Continue reading the quest tree and readiness from the fetched default branch and keeping the single `quest/<path>` claim ref lease so a quest cannot be claimed twice across default and release branches.
   - Pin the selected upstream base SHA before creating the empty claim commit (whose sole parent is `<base>`), push the claim branch, and open the draft PR targeting `--base <branch>` (with zero default-branch commits in its initial diff and linking the quest from the default branch).
   - Update `releaseQuest` (`start.ts:444-450`) and `staleLocal` (`start.ts:146-149`) so releasing an unclaimed/empty draft and pruning stale local claims handle non-default base branches cleanly.
2. **Verification:**
   - Extend `test/start.test.ts` covering `--base release` (initial diff empty against `release`, zero trunk commits, draft PR targets `release`), concurrent default-vs-release claim rejection, missing `--base` failure, fork push destinations, and `--release` / retry cleanup.
   - Document `--base` in `README.md`.

## Closes

- [#1756](https://github.com/kixel-ai/quest/issues/1756)
