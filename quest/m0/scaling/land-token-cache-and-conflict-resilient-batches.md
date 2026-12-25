# [M] Cache quest-land push tokens, add repo GC, settle link-only deletes in batches, and pack across conflicts

## Goal

Eliminate uncached per-push App JWT token minting and unbounded bare-repo growth in `quest-land`, prevent a single conflicting or link-only delete/modify PR from collapsing an 8-PR squash batch down to 1 PR, shrink late-mutation abort races during `land()`, and clean up merged `quest/*` branches so stale refs never accumulate.

Non-goals: introducing multi-candidate speculative trains or parallel bisection branches (`candidate-b` rollout is handled in `/quest/m1/scaling/land-parallel-bisection.md`) or refactoring `quest-land` into a multi-tenant daemon.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` scaling audit): ✅ enable `settleDeleted()` (with a `treeCheck()` guard) during queue batch assembly, skip over a conflicting pick `k` to continue packing non-conflicting picks up to `batchSize`, run `moveHead()` concurrently across batch members, and pair with push-token caching and `privateRepository` GC (rejected: keeping strict FIFO batch truncation on conflict; deferring queue-algorithm improvements).

Implementation:

- **Cache push & delete installation tokens (`packages/land/src/land-watch.ts`)**:
  - Cache `mint(own.push)` and `mint(own.pushWorkflows)` with the same 50-minute expiry guard used by `land-daemon.ts` and `land-git.ts` (invalidating and re-minting on HTTP 401/403 auth failure), cutting 22 App JWT REST calls per 8-PR batch down to zero in steady state.
- **Pin fetched base refs in bare queue clones (`packages/land/src/land-daemon.ts`, `packages/land/src/land-git.ts`, `packages/land/src/land-watch.ts`)**:
  - Pin the fetched base SHA under a local ref in `privateRepository` (e.g., `refs/quest/base/<base>`) after each fetch so Git advertises `have` commits on subsequent bare-SHA fetches (downloading only delta objects instead of duplicate full-history packs) and keeps base objects reachable before running `git gc --auto` / `git maintenance run --auto`.
- **Settle link-only quest delete/modify conflicts during batch assembly (`packages/land/src/land.ts`, `packages/land/src/land-queue.ts`)**:
  - Allow `MergeWorktree.merge()` to invoke `settleDeleted()` during batch assembly (not just `recovery`), and whenever `settledDeleted.length > 0`, verify the resulting staged tree with `treeCheck()` (accepting the merge if no new quest-tree errors are introduced, else treating it as a merge conflict) so PRs touching links to a quest deleted earlier in the batch still pack cleanly.
- **Skip conflicting picks instead of truncating the batch (`packages/land/src/land-queue.ts`)**:
  - When pick `k` conflicts with picks `1..k-1` during batch assembly, skip `k` and continue trying later eligible picks up to `batchSize` (instead of breaking immediately once `members.length > 0`). Preserve forward progress for skipped picks by letting them lead the next batch after `1..k-1` land (or enter normal recovery if they already conflict with `base`).
- **Concurrent `moveHead()` & stale `quest/*` ref cleanup (`packages/land/src/land-queue.ts`)**:
  - After pre-validating `standsAt()` for all batch members, execute `moveHead()` (and `shows()` polling) concurrently across the batch instead of sequentially, shrinking the window where a late edit/push aborts the whole passing batch while preserving full rollback via `restoreHeads()` on any failure.
  - During `settle()`, delete same-repository `refs/heads/quest/*` head branches once the PR is merged if GitHub did not auto-delete them, leasing the deletion strictly on the **landed commit / moved head SHA (or tested PR head SHA)** (`--force-with-lease=<branch>:<expected-sha>`) rather than reading the live remote branch head, so any commit pushed after the landing leaves the branch intact while preventing stale claim refs from triggering GraphQL storms in `held()`.
- **Verification**:
  - Add unit and property/simulation tests in `packages/land/test/` verifying: cached push/workflow token reuse + 401 refresh; pinned `refs/quest/base/<base>` delta fetches; link-only delete/modify packing with `treeCheck()` pass and refusal on broken tree; skip-over batch packing under synthetic conflict graphs (verifying no starvation across rounds); concurrent `moveHead()` + rollback when one member fails; and same-repo `quest/*` branch cleanup on merge that succeeds when the ref matches the landed/tested SHA and refuses deletion when a follow-up commit was pushed.
  - Run `just check` and `just test`.

## Related

- [Support parallel two-half bisection (candidate-b) in quest-land and queue-run](/quest/m1/scaling/land-parallel-bisection.md) - adds parallel bisection halves on batch failure
- [Split packages/manifest from core and decouple packages/land from cli](/quest/m1/conflict-decoupling/split-core-and-decouple-land-from-cli.md) - touches `packages/land` boundaries
