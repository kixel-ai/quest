# [S] Triage conflicting armed PRs missing result contexts in quest land own queue

## Goal

Separate conflict triage from build admission in `quest land`'s own queue so an armed PR whose head lacks required result contexts (currently held in `plan.waiting` without conflict triage or journal output) is checked against the live base using the queue's merge logic, dropped as `merge_conflict` when it truly conflicts, and logged once per `(head, base)` to `own.lines`.

Non-goals: auto-dispatching repository workflows from the watcher, treating missing result contexts alone as a merge conflict, reworking the existing per-PR `Waiting` check (`land-queue.ts:1202-1213`), or letting a PR missing required result contexts enter `plan.queue` and land.

## Plan

Verified in code (`packages/cli/src/land.ts:343-346,423-444,543-556`, `packages/cli/src/land-queue.ts:537-577,1140,1202-1214`): when an armed PR conflicts with its base, GitHub creates no merge ref and runs no `pull_request` workflow, so required result contexts (such as `Main queue`) never report on the head SHA. `resolveQueue` places the PR in `plan.waiting`; while `land-queue.ts:1202-1213` already posts a per-PR `Waiting` check naming the pending contexts, `ownPass` never passes `plan.waiting` to `own.assemble()` (the only path that runs `worktree.merge()` and calls `own.drop(..., "merge_conflict", ...)`) and never logs a journal line to `own.lines`.

Implementation:
1. **Carry full triage fields on waiting armed entries (`packages/cli/src/land.ts`):**
   - Preserve the entry fields (`id`, `title`, `repository`, `branch`, `maintainerCanModify`, etc.) needed to run conflict checks and `own.drop()` on `plan.waiting` items (and optionally query `mergeStateStatus` in `QUEUE` GraphQL strictly as a hint, never proof, because GitHub's mergeability can be stale and Quest's merge driver resolves some conflicts).
2. **Conflict triage before build admission (`packages/cli/src/land-queue.ts`):**
   - In `ownPass`, for an otherwise eligible armed PR waiting on missing required result contexts, check the exact live head against the live base using the queue's existing `MergeWorktree` + `quest resolve` merge logic.
   - Distinguish actual merge conflicts from fatal git/environment errors (such as exit `128`) before classifying as `merge_conflict`, and remove confirmed base conflicts through `own.drop(..., "merge_conflict", ...)` so they reach the author/fixer instead of sitting stuck in `plan.waiting`.
   - If the merge is clean, keep the PR in `plan.waiting` (preserving the existing `Waiting` check)—never admit a PR missing required contexts into `plan.queue` to build or land.
3. **Deduplicated journal logging (`own.lines`):**
   - Log each missing-context wait or confirmed conflict once per `(head, base)` and recheck automatically when either SHA changes, so stuck PRs are visible in the journal without per-poll noise.
4. **Verification (`test/land-queue-*.test.ts`):**
   - Missing-context PR with a true base conflict is dropped as `merge_conflict` and logged once.
   - Missing-context PR with a clean merge stays waiting, logs the missing context once, and does not land.
   - Missing-context PR whose conflict is only with a batch sibling (clean against base) is not misclassified as a base conflict.
   - Changing head or base SHA re-triggers the check and log.

## Closes

- [#1901](https://github.com/kixel-ai/quest/issues/1901)

## Related

- [Split quest land into an internal package and delete land-fix and land-bump](/quest/m1/slim-quest/split-and-trim-land.md) - retains own-queue deterministic merges and conflict handbacks while deleting the LLM fixer
- [Require a success conclusion for merge-queue candidate checks](/quest/m0/queue-require-success.md) - adjacent candidate check evaluation in `land.ts` and `land-queue.ts`
