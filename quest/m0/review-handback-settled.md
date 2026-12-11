# [S] Retire settled tiebreaker hand-backs when a rerun resolves all findings

## Goal

When `quest review` runs a follow-up round on the same `(head, mergeBase)` after a contributor's PR body is edited and reviewers explicitly settle every hand-back finding (`severity === "high" || irreversible`) as `fixed` so zero open findings remain, retire any prior tiebreaker hand-back held only by those now-settled findings instead of re-holding it, locking the branch at `next decide`, and refusing to record a pass.

Non-goals: clearing a `redesign.needed` hand-back without a new commit or `--accept`, clearing a hand-back on an unchanged rerun (`ran.every((each) => each.unchanged)`), clearing a hand-back on an unchanged-head, unchanged-body `--responses` rerun or a same-head `--new` restart where prior findings are only `superseded` or `refuted`, or passing PR bodies to reviewers on non-contributor PRs. Passing `contributorBody` to cross-check and tiebreaker was already landed in [kixel-ai/quest#1715](https://github.com/kixel-ai/quest/pull/1715) (`packages/cli/src/review.ts:4476`).

## Plan

Verified on `main` in `packages/cli/src/review.ts:4256-4280` and `handBack()` (`packages/cli/src/review.ts:4408-4416`): when seats run (`ran.some((each) => !each.unchanged)`) and settle every finding so `openIndexed(round)` is empty for all seats, `crossCheck()` returns `undefined`. Line 4280 then falls back to `handBack(tiebreaks, head, mergeBase)`, which returns the previous round's unaccepted `Tiebreak` because `head` and `mergeBase` did not change, re-displaying the old rulings, re-locking the checkpoint at `next decide`, and skipping review recording.

- Reconcile any pending `handBack(tiebreaks, head, mergeBase)` against the newly run rounds before deciding whether it still holds:
  - If no seat ran (`ran.every((each) => each.unchanged)`), keep the pending hand-back as today so an unchanged rerun still requires an attested `--accept`.
  - If `prior.redesign.needed` is true on the same `(head, mergeBase)`, keep the hand-back locked until a new commit changes `head` or the maintainer runs `--accept`.
  - Retire the pending hand-back on the same `(head, mergeBase)` only when all of the following hold:
    1. A full multi-seat review ran (`ran.some((each) => !each.unchanged)`), zero open findings remain across all seats, and `!prior.redesign.needed`.
    2. Every finding that triggered the hand-back (each ruling in `prior.rulings` matching `packages/cli/src/tiebreak.ts:338`'s `severity === "high" || irreversible` predicate, including dismissed high findings) was explicitly settled as `fixed` by its raising seat in the new round, never merely `superseded` (as on a same-head `--new` restart) and never `refuted`.
    3. Every hand-back ruling in `prior.rulings` matching the hand-back predicate is on a contributor's `PR body` AND the contributor body digest (`Session.given.body` at `packages/cli/src/review.ts:3976`) actually changed from the digest recorded on the `Tiebreak`. A hand-back holding any code ruling (`file !== "PR body"`) cannot retire on an unchanged `head` (even via `--responses`); it clears naturally once a new commit changes `head` or the maintainer runs `--accept`.
  - Record retirement in `tiebreaks` (for example by marking it superseded/retired or appending a cleared record) so a subsequent unchanged rerun or `--accept` cannot resurrect the stale hand-back.
  - Bind `Tiebreak` to the contributor body digest (`Session.given.body`) so a contributor PR body edit on the same `head` never reuses an obsolete body ruling or attests a new body from an older review.
- Verification: add deterministic fake-reviewer tests in `test/review-tiebreak.test.ts` covering:
  1. Round 1 upheld high finding on a contributor `PR body:` -> body edited on same `head` -> Round 2 reviewer explicitly settles it as `fixed` with 0 open findings -> no stale hand-back, pass records cleanly.
  2. Same-head `--new` restart where prior findings are marked `superseded` and fresh reviewers report 0 findings -> hand-back stays locked.
  3. Same-head, unchanged-body `--responses` rerun where the reviewer marks an upheld finding settled without a body change -> hand-back stays locked.
  4. Round 1 `redesign.needed` hand-back -> same `head` rerun with 0 open findings -> stays locked until `--accept` or new `head`.
  5. Unchanged rerun with a pending hand-back -> stays locked.
  6. Verify the new tests fail before the fix.

## Closes

- [#1691](https://github.com/kixel-ai/quest/issues/1691)
