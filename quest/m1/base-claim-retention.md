# [S] Keep a --base claim held after its release PR merges

## Goal

Once a `quest start --base <branch>` PR merges into a non-default branch, nothing offers that quest for new work until a deletion-only PR retires it on the default branch, even after GitHub deletes the `quest/<path>` branch (`kixel-ai/quest` and `moq-dev/moq` set `delete_branch_on_merge`). Both `held()` in the CLI and `v_claims` on Kixel Quest keep the quest held over that window.

Non-goals: new claim state on the forge, or changing claims that target the default branch.

## Plan

Found in [kixel-ai/quest#1893](https://github.com/kixel-ai/quest/pull/1893): `held()` (`packages/core/src/github/claims.ts`) frees a claim branch only for a PR merged into the default branch, but it and `v_claims` only see claims through a live branch or open PR, so auto-delete frees the quest as soon as the release PR merges. `v_claims` and its seed (`packages/server/src/shared/sync-tree.ts`) still free a branch merged into any base.

## Waiting

- Maintainer: How should a merged `--base` claim stay held once GitHub auto-deletes its branch?
  - Retire on land (Recommended) - `/quest-merge` (or the queue) opens the deletion-only PR into the default branch as soon as a `--base` PR lands, so the window closes without new claim state; `v_claims` also learns the default branch so it stops freeing release merges
  - Query merged PRs - `held()` also lists closed PRs merged into non-default bases for every quest branch, even once deleted (one more API read per ready quest on every `unblocked`/`start`), with a matching `v_claims` change
  - Keep the branch - exempt `quest/*` branches merged into non-default bases from auto-delete (a ruleset or post-merge restore), so today's branch-based `held()` keeps working

## Related

- [#1756](https://github.com/kixel-ai/quest/issues/1756) - `quest start --base`, shipped in kixel-ai/quest#1893
