# [S] Parallelize pullRequestStatuses, deduplicate quest next sweeps, and batch abandoned hold lookups

## Goal

Cut `quest next` and `quest status` wall-clock latency from 15–45s down to a few seconds at 50 open PRs and cut their GitHub GraphQL/REST and `POST /ingest/pr-state` fan-out per call.

Non-goals: changing `quest next` classification policies, adding single-PR filtering (`[pr...]` is handled in `/quest/m1/cli-redesign/next-single-pr-json-and-exit-codes.md`), or turning `kixel.quest` into a GitHub PR mirror.

## Plan

- **Bounded concurrency in `pullRequestStatuses()` (`packages/github/src/status.ts`)**:
  - Replace the serial `for (const [index, pull] of pulls.entries()) await pullRequestStatus(...)` loop with a bounded worker pool (e.g., concurrency 8, preserving deterministic output ordering by index) so per-PR REST (`issues/:n/events`, `/compare/:base...:sha`, `/activity`) and `baseMergeReaches` calls overlap instead of stacking serially across 50 PRs.
- **Single batched `abandoned()` check in `openPullFiles()` (`packages/github/src/files.ts`)**:
  - Collect all open PR nodes across GraphQL pagination first, then call `abandoned(allNodes.map(heldPull), ends)` **once** instead of once per 12-PR page—reducing `POST /ingest/pr-state` round trips per `quest next` from `ceil(P / 12)` down to 1.
- **Deduplicate open-PR sweeps in `quest next` (`packages/cli/src/pr/next/gather.ts`, `packages/cli/src/pr/claims.ts`)**:
  - Eliminate redundant `openPullRequests()` calls across `gather.ts` and `held()` by passing the already-fetched open PR list into `held()` (and deriving any overlapping fields from one open-PR GraphQL fetch), cutting full-repo open-PR sweeps from 3 down to 1.
  - Reuse the parsed base-commit quest tree across all `landingCheck()` evaluations sharing the same `base` commit within one `quest next` pass instead of re-running `treeCheck(dir, base)` per PR.
- **Verification**:
  - Add unit tests in `packages/github/test/` and `packages/cli/test/` asserting: `pullRequestStatuses()` preserves input order under out-of-order completion and respects the concurrency bound; `openPullFiles()` invokes `holdEnds` at most once across multi-page (>12 PR) responses; `quest next` makes one open-PR list sweep and avoids duplicate `treeCheck` calls on identical commits.
  - Run `just check` and `just test`.

## Related

- [Add single-PR quest next, retire quest writer, and unify JSON and exit codes](/quest/m1/cli-redesign/next-single-pr-json-and-exit-codes.md) - touches `packages/cli/src/pr/next/` for single-PR triage
- [Buffer ClickHouse writes, deduplicate repository_names, cache pr-state push checks, and move webhook tree sync off-thread](/quest/m0/scaling/server-ingest-batching-and-auth-cache.md) - complements batched `abandoned()` with cached `canPush` on `pr-state`
- [Index quest trees to O(N+E), cache blob ASTs, and bound git history scans](/quest/m1/scaling/linear-quest-tree-index-and-scoped-git.md) - further speeds up `treeCheck()` per commit
