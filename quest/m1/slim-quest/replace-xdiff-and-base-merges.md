# [M] Replace pure-TS xdiff and REST BaseMerges with git merge-file and local git merge-tree

## Goal

Cut ~3,040 LoC by deleting the 717-line pure-TypeScript port of Git's C `xdiff` (`packages/core/src/xdiff.ts`) and the GitHub-REST `BaseMerges` tree re-merger (`packages/core/src/base-merge.ts`, `packages/github/src/history.ts`, `packages/cli/src/pr/local-history.ts`), replacing `quest resolve`'s line-merge with `git merge-file --diff3` and `review-trust.ts`'s clean-base-merge carry-over with local `git merge-tree --write-tree`.

Non-goals: dropping `quest resolve`'s quest link-list (`## Required`, `## Related`, `## Closes`) conflict resolution, or changing `quest-land`'s merge-queue execution semantics.

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan` CLI deletion diet): ✅ replace `core/xdiff.ts` and REST `BaseMerges` with `git merge-file` + local `git merge-tree --write-tree` (rejected: keeping REST `BaseMerges` and replacing only `xdiff.ts` in `quest resolve`; dropping clean-base-merge review carry-over completely; keeping pure-TS `xdiff` & REST `BaseMerges`). Why: `xdiff.ts` was ported solely so a retired Cloudflare Worker merge queue that could not run `git` could match `git` byte for byte; zero code in `packages/server` or `packages/cache` imports it today, and both `quest` and `quest-land` run on hosts with `git`.

Implementation:

- **Replace `xdiff.ts` in `quest resolve` (`packages/cli/src/quest/resolve.ts`, `packages/core/src/merge.ts`)**:
  - Delete `packages/core/src/xdiff.ts` and the Myers/Histogram `merge()` implementation in `packages/core/src/merge.ts`.
  - In `packages/cli/src/quest/resolve.ts`, run `git merge-file -p --diff3 -L <ours> -L <base> -L <theirs> <ours> <base> <theirs>` (parsing the diff3 conflict chunks into `Chunk[]` in ~40 lines) and feed those chunks to `packages/core/src/merge.ts`'s quest link-list & inline-link conflict resolver (`resolveLists` / `mergeLinks`), preserving binary-file handling and exit codes (`0` clean, `1` conflicts remain, `2` error).
- **Replace REST `BaseMerges` with local `git merge-tree --write-tree`**:
  - Delete `packages/core/src/base-merge.ts` and `packages/cli/src/pr/local-history.ts` (and remove `localHistory` from `GitHubReadDependencies`). Keep only the minimal REST `recursiveTree` / `tree` / `mergeBase` helpers in `packages/github/src/history.ts` (or inline into `packages/github/src/files.ts`) that `packages/github/src/files.ts:178` uses to list files for PRs exceeding GitHub's 300-file REST cap.
  - Provide a small local `baseMergeReaches(root, head, baseSha, reviewedSha)` callback on `GitHubReadDependencies` (~50–70 lines): when `head` or `reviewedSha` is absent from the local clone's objects, fetch the missing PR ref/commit (`git fetch --no-tags`) on demand before walking first-parent merge commits from `head` while `theirs` is an ancestor of `baseSha` and verifying each merge commit's tree equals `git merge-tree --write-tree <ours> <theirs>` (or `quest resolve` when `.gitattributes` sets `merge=quest` on touched quest files). When a caller has no local checkout or the fetch fails, return `unknown` and set `unread` (never reporting a carried pass as `stale`).
  - Propagate `unread` end-to-end so a transient local-fetch or missing-clone failure never dispatches a redundant paid review: add an optional `reviewUnread?: string` field to `Status` (`packages/core/src/forge.ts`) populated from `countedReview`'s `unread` in `packages/github/src/status.ts:234` (instead of discarding `unread`), and in `packages/cli/src/pr/next.ts:477` return `{ action: "wait", reasons: [reason("review_unverified", status.reviewUnread)] }` whenever `status.reviewUnread` is set and no review is `counted` (while preserving `dispatch_review: missing_review` when `reviewRecord.state === "unknown"` without `reviewUnread`, such as an uncomparable GitHub diff in `packages/cli/test/next.test.ts:211-214`; `quest merge --land` continues failing closed on `unread`).
  - Wire this callback in `packages/cli/src/commands/cli.ts` and in `packages/land/src/` (where the local mirror/checkout already holds both base and PR commits).
- **Tests**:
  - Delete `packages/cli/test/base-merge.test.ts` (replacing with focused `git merge-tree` tests in `review-trust` / `cli`) and trim `packages/cli/test/merge.test.ts` to test diff3-chunk parsing and quest link-list resolution; keep `packages/cli/test/resolve.test.ts` passing end-to-end against real `git merge-file`.
  - Verification: `just check`, `just test`, and `packages/land` suites pass.
