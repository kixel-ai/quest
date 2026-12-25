# [M] Make quest ready's Waiting gate durable with quest:awaiting-pick and harden claim rollbacks

## Goal

Prevent `quest ready` partial failures and retries from auto-landing a PR whose `## Waiting` items were never confirmed by a maintainer, make `quest start` and `quest start --release` resilient to partial failures without stranding unowned drafts or un-releasable PRs, and close concurrent PR body clobber and retirement-ref races.

Non-goals: moving PR lifecycle verbs under `quest pr` or fencing shared-account `quest:active` hold collisions (owned by [Consolidate PR lifecycle under quest pr with session-bound holds](/quest/m1/cli-redesign/pr-lifecycle-and-session-holds.md)).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` reliability and error-DX audit; `quest ready` auto-landing introduced in [#2487](https://github.com/kixel-ai/quest/pull/2487)): ✅ mark draft PRs ready first and add a visible `quest:awaiting-pick` label before stripping `## Waiting` so partial-failure retries never auto-enqueue without a human pick (rejected: hidden `<!-- quest:waiting-cleared -->` PR-body HTML comment; local-only `session-holds` marker that breaks cross-host retries; clearing `quest:awaiting-pick` on a subsequent push, which would let a conflict-resolution merge auto-land unconfirmed `## Waiting` items).

Implementation:

- **Durable `quest:awaiting-pick` safety gate (`packages/core/src/hold.ts`, `packages/github/src/hold.ts`, `packages/cli/src/pr/hold.ts`, `packages/cli/src/commands/pr.ts`)**:
  - Define `AWAITING_PICK_LABEL = "quest:awaiting-pick"` in `packages/core/src/hold.ts` (distinct from `isHoldLabel` so it never counts as an active work hold) and surface it in `Snapshot` from `packages/github/src/hold.ts`.
  - Reorder `finish()` in `packages/cli/src/pr/hold.ts` when `handedBack(fresh.body)` is true:
    1. Call `markPullRequestReadyForReview` first (while `## Waiting` is still intact if this fails).
    2. Add `quest:awaiting-pick` (creating the label if missing, skipping only for fork authors without label rights who cannot auto-enqueue anyway).
    3. Strip `## Waiting` via `updatePull`.
  - In `registerReady` / `writes.enqueue()`, refuse auto-enqueuing whenever `quest:awaiting-pick` is present (even on a retry where `handedBack(fresh.body)` is already false, and across subsequent agent pushes such as conflict-resolution merges).
  - Remove `quest:awaiting-pick` only when a maintainer picks the head via `quest merge` (`pick()`) or manually removes the label on GitHub.
- **Idempotent `quest start` and `quest start --release` (`packages/cli/src/pr/start.ts`, `packages/cli/src/commands/quest.ts`)**:
  - Record hold ownership (`record()` and `noteBranch()`) immediately after `openDraft` succeeds and before `place()` runs, so a checkout/submodule failure leaves a recoverable, `--takeover-ended`-capable claim and prints exact recovery guidance naming the PR URL.
  - Isolate rollback steps in `openDraft`: wrap `deleteBranch` in `try/catch` so a failed rollback push neither masks the original `writes.open` error nor skips `writes.close` on race-check failure or race loss.
  - Fix `releaseQuest` so when `deleteBranch` already succeeded on a prior interrupted attempt (remote branch missing), it still finds and closes open empty-claim draft PRs for that branch instead of failing with `has no branch <branch> to release`.
- **PR body concurrency & backport retirement race (`packages/cli/src/pr/writes.ts`, `packages/cli/src/pr/retire.ts`)**:
  - In `GitHubWrites.patch()`, re-verify `updatedAt`/body before writing and retry read-patch-write (up to 3 times) if concurrent `decide`/`caused-by`/`ready`/`quest-land` edits modified the body between read and update.
  - In `retire.ts`, handle HTTP 422 (`Reference already exists`) on `POST /git/refs` by re-reading the branch and reusing it if `deletesOnly()` passes (returning a `Refusal` only if its contents diverge).
- **Tests**: unit tests in `packages/cli/test/` covering `quest ready` crash/retry between ready, label, strip, and release; `quest:awaiting-pick` blocking retry auto-land and persisting across agent pushes until `quest merge` (or manual label removal); `quest start` rollback isolation and post-`openDraft` owner recording; `quest start --release` closing a draft PR whose branch is already deleted; and `retire.ts` 422 convergence.

## Related

- [Consolidate PR lifecycle under quest pr with session-bound holds](/quest/m1/cli-redesign/pr-lifecycle-and-session-holds.md) - inherits `quest:awaiting-pick` and `--abort` cleanup onto `quest pr`
