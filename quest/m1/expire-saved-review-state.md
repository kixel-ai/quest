# [S] Expire merged-PR saved review state and reclaim pinned reviewed refs

## Goal

Automatically expire saved review state files under `<git-common-dir>/quest/review/` once their PR has merged and no local branch `.last` pointer or active saved review's `continuedFrom` digest still references them, so `refs/quest/reviewed/<sha>` pins no longer accumulate unboundedly in long-lived clones (199 of 223 pins retained in practice after `#3103`).

Non-goals: expiring saved reviews for `CLOSED`-unmerged PRs (a replacement PR may continue a closed PR's rounds), or deleting state when forge reachability fails.

## Plan

Decided 2027-01-01 (maintainer, `/quest-plan` backlog audit of [#3106](https://github.com/kixel-ai/quest/issues/3106)): ✅ import `#3106` into `m1` gated on `#3103` (`review-reducer-and-sandbox-proofs.md`) and `revert-pre-2996-review-log-shim.md` (which bumps local review state to `.v3.json`), expiring merged-PR review files during review cleanup so `pruneReviewedRefs()` actually reclaims old `refs/quest/reviewed/` pins.

- **Define safe expiry eligibility (`packages/cli/src/review/state.ts`, `packages/cli/src/review/base.ts`):**
  - Scan `<git-common-dir>/quest/review/*.v3.json` during review reaping/pruning, building the reference graph of:
    1. every live branch `.last` pointer (`*.last` files pointing to a PR key), and
    2. every `continuedFrom` digest referenced by any other unmerged saved review state file.
  - For pre-`.v3.json` legacy state files (`.json`, `.v2.json`, and their stale `.last` pointers, which no current binary can resume once `revert-pre-2996-review-log-shim.md` removes `legacy.ts`), expire them by age (e.g. mtime older than 14 days) once their `.lock` is free, rather than failing closed forever when they cannot be parsed as `.v3.json`.
  - For each `.v3.json` saved review file whose recorded `floor.pull` (or PR state key) names a PR and is not currently locked or referenced by an active `continuedFrom` chain, query the forge (batched) for whether that PR is `MERGED`:
    - **Delete** the PR's saved state file (and clear any `.last` pointer that targets only that merged PR whose branch is gone or no longer needs it) only when the forge explicitly confirms `MERGED` (never on `CLOSED`-unmerged, `OPEN`, or any forge/network error — fail closed).
    - Take the target file's `.lock` before unlinking so an active `quest review` can never race with expiry.
  - Run `pruneReviewedRefs()` after expiring merged and aged-out legacy review files so newly unreferenced `refs/quest/reviewed/<sha>` pins are deleted in the same pass.
- **Verification:**
  - Add unit tests in `packages/cli/test/` verifying:
    - Merged PR state files and their `refs/quest/reviewed/<sha>` pins are removed once unreferenced.
    - `CLOSED`-unmerged PR state files stay intact so replacement PRs can continue rounds.
    - State files referenced by another active state's `continuedFrom` digest or live `.last` pointer stay intact.
    - Forge/network errors fail closed and leave all saved state files untouched.
    - Locked state files are skipped cleanly without blocking.
  - Run `just gate`.

## Required

- [Add stateful RoundRecord + stall model checks and unify reviewer sandbox confinement](/quest/m1/review-reducer-and-sandbox-proofs.md) - PR #3103 introduces `refs/quest/reviewed/` pruning and edits `state.ts`/`base.ts`
- [Revert pre-#2996 review log resume shim](/quest/m1/slim-quest/revert-pre-2996-review-log-shim.md) - bumps saved review state filename to `.v3.json` and removes legacy fallbacks in `state.ts`

## Closes

- [#3106](https://github.com/kixel-ai/quest/issues/3106) - Expire saved review state once its PR lands
