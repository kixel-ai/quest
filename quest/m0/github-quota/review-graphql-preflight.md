# [S] Consolidate quest review preflight reads into GraphQL

## Goal

Move `quest review`'s read-only upfront selection and preflight lookups (`GET /repos/:o/:r` in `upstream`, `GET /pulls/:n` snapshot at `packages/cli/src/review-record.ts:353`, and `baseTip` branch tip read) into a single 1-point GraphQL query so `quest review` shifts ~20k/week of charged `core` REST reads onto the 80–95% free GraphQL bucket while preserving all post-write status and fresh-body guards on REST.

## Plan

1. Replace the separate REST preflight reads in `packages/cli/src/review-record.ts` (repository lookup/push permission in `upstream`, PR snapshot at line 353, and `baseTip()`) and `packages/cli/src/review.ts` with one GraphQL query reading `repository(owner, name)` (`databaseId`, `viewerPermission`, `isPrivate`, `isFork`, `parent { isPrivate }`) and `pullRequest(number)` (`body`, `baseRefName`, `baseRef { target { oid } }`, `headRefOid`, `author { login }`).
2. **Keep fresh post-write and mid-run guards on REST:**
   - Keep `latest()` and `newest()` (`packages/cli/src/review-record.ts:460-473, 540`) on REST `/commits/:sha/statuses?per_page=100` — every caller (`review-record.ts:826, 938, 1014, 1020`) is a post-write supersession, retry, or carry guard that compares numeric REST status IDs (`statusId()`) and walks per-diff `target_url` history across PRs sharing a head SHA, which GraphQL `StatusContext` does not expose.
   - Keep `body()` (`review-record.ts:485-487`) reading fresh PR state on REST when `edited()` (`review-record.ts:992`) checks for mid-run PR body edits, so a round never records a pass against a stale preflight body.
   - Keep `POST /repos/:o/:r/statuses/:sha` on REST (GitHub exposes commit-status writes only on REST).
3. Preserve private-of-public fork isolation (coordinate with [kixel-ai/quest#1890](https://github.com/kixel-ai/quest/pull/1890) in `packages/cli/src/review-record.ts`) so fork attribution and cache bypass stay intact.
4. Add/update unit tests in `packages/cli/test/` verifying:
   - `quest review` preflight resolves repository metadata/push permission, PR snapshot, and `baseRef.target.oid` in one GraphQL query with zero REST `GET /repos/:o/:r`, `GET /pulls/:n` (selection), or `GET /branches/:base` calls; and
   - mid-run body edits (`edited()`) and post-write status guards (`latest()`/`newest()`) still read fresh REST state.
