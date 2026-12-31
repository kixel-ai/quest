# [S] Fix GitHub ETag disk-cache bypass, watchPull event loss, and client/files bugs

## Goal

Fix the verified bugs in `packages/github/src/`: cross-process ETag disk-cache bypass after `METADATA_TTL` (15m) on 304 responses without `ttl`, permanent timeline/comment event loss in `watchPull` when deletions shrink page counts, missing `mergeMethod` verification in `GitHub.land()`, and snapshot/diff/anchor bugs in `files.ts` and `signals.ts`.

Non-goals: splitting `packages/github/src/client.ts` into separate modules (tracked in `/quest/m1/cli-redesign/split-pr-hold-and-github-client.md`), or `headTreePaths()` slash-branch/truncation fixes (tracked in `/quest/m0/close-pr-policy-and-land-recovery-gates.md`).

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ isolate `packages/github/src/` runtime fixes into a focused `[S]` quest so the 15-minute ETag cache bypass and `watchPull` event loss land cleanly without waiting on CLI PR-flow or review-engine changes (rejected: bundling `packages/github`, `cli/src/pr`, and `cli/src/review` into one 25-file PR).

- **Fix ETag disk-cache expiration (`packages/github/src/client.ts:640-656,737-748`):**
  - On HTTP 304 for repository metadata routes (`named?.metadata`), refresh `cachedAt` on disk even when `options.ttl === undefined` so subsequent CLI processes continue seeding `this.isolation` and hitting the persistent ETag cache beyond `METADATA_TTL` (15m).
- **Fix `watchPull` shrinking-page event loss (`packages/github/src/wait.ts:435-445,497-504`):**
  - In `pager()`, when `page > 1` returns empty (because deleted timeline items or review comments shrank the list onto an earlier page), rewind to the preceding page so subsequent events on that page are never permanently missed.
- **Fix `GitHub.land()`, `files.ts`, and `signals.ts`:**
  - In `client.ts:1084-1108,1300-1303` (`GitHub.land`, `LANDING_STATE`), select and verify `autoMergeRequest.mergeMethod` when adopting an existing auto-merge request.
  - In `files.ts:272-279` (`diff`), distinguish file↔directory (`type === "tree"`) replacements as `"removed"`/`"added"` rather than `"modified"`.
  - In `files.ts:310-335,524-565` (`pullFiles`, `openPullFilesAndPulls`), propagate refreshed >100-file PR snapshots back to `pulls[i]` so `files[i].headSha` and `pulls[i].pull.sha` stay synchronized.
  - In `signals.ts:39-44` (`anchorOf`), handle URLs lacking `#` without slicing the final character into a false substring match.
- **Proof & verification:**
  - Extend `packages/cli/test/response-cache.test.ts` with a cross-process `t >= METADATA_TTL` + 304 (without `ttl`) + sub-route cache-hit test.
  - Extend `packages/cli/test/wait.test.ts` with timeline and review-comment deletion scenarios shrinking page count across polls.
  - Add unit tests for `GitHub.land()` `mergeMethod` mismatch, `files.ts` file↔directory diffs and >100-file re-reads, and `signals.ts` fragmentless URLs.
  - Run `just gate`.
