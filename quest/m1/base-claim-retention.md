# [S] Keep a --base claim held after its release PR merges

## Goal

Once a `quest start --base <branch>` PR merges into a non-default branch, nothing offers that quest for new work until a deletion-only PR retires it on the default branch, even after GitHub deletes the `quest/<path>` branch (`kixel-ai/quest` and `moq-dev/moq` set `delete_branch_on_merge`). Both `held()` in the CLI and `v_claims` on Kixel Quest keep the quest held over that window.

Non-goals: new claim state on the forge, or changing claims that target the default branch.

## Plan

Found in [kixel-ai/quest#1893](https://github.com/kixel-ai/quest/pull/1893): `held()` (`packages/core/src/github/claims.ts`) frees a claim branch only for a PR merged into the default branch, but it and `v_claims` only see claims through a live branch or open PR, so auto-delete frees the quest as soon as the release PR merges. `v_claims` and its seed (`packages/server/src/shared/sync-tree.ts`) still free a branch merged into any base.

Decided 2026-12-13 (maintainer, `/quest-run`): ✅ Prepare a deletion-only PR against the default branch **before** the backport lands. Count the open retirement PR as the claim, and allow it to land only after the matching backport merges into the selected base. Opening it afterward leaves a gap when GitHub deletes the original branch. Rejected querying merged PR history for every ready quest and changing repository branch deletion settings.

- Reuse the matching retirement PR on retry. Keep release changes out of its diff. Confirm the claim is visible before letting the backport land.
- Make `held()`, `v_claims` and the initial sync agree across branch deletion and restart. A merge into another base must not free the claim.
- Verify that a failed or closed-unmerged backport cannot retire the quest, that the quest stays unavailable between merges even with auto-delete, and that default-branch claims are unchanged.

## Related

- [#1756](https://github.com/kixel-ai/quest/issues/1756) - `quest start --base`, shipped in kixel-ai/quest#1893
