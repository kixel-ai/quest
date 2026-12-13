# [S] Consolidate quest review preflight reads into GraphQL

## Goal

Move `quest review`'s read-only preflight lookups (`GET /repos/:o/:r`, `GET /pulls/:n`, and the common-case `GET /commits/:sha/statuses` check in `packages/cli/src/review-record.ts` and `packages/cli/src/review.ts`) into a single 1-point GraphQL query so `quest review` shifts most of its ~31.5k/week charged `core` REST reads onto the 80–95% free GraphQL bucket without losing target-specific status history.

## Plan

1. Replace the separate REST preflight reads in `packages/cli/src/review-record.ts` (repository info/push permission, `body()`, `baseTip()`, and common-case `latest()`/`newest()`) and `packages/cli/src/review.ts` with one GraphQL query reading `repository(owner, name)` (`databaseId`, `viewerPermission`, `isPrivate`, `isFork`, `parent { isPrivate }`, `ref(qualifiedName: $baseRef) { target { oid } }`), `pullRequest(number)` (`body`, `baseRefName`, `headRefOid`, `author { login }`), and the head commit's `status { context(name: "quest review") { state description targetUrl creator { __typename login } } }`.
2. **Preserve full status history where target-specific matching matters:** GraphQL `status.context(name:)` returns only the single newest status for that context. Keep the REST `/commits/:sha/statuses?per_page=100` history walk (`latest()` in `packages/cli/src/review-record.ts:460-473`) whenever:
   - `newest(sha, from)` (`review-record.ts:540`) is called with a specific diff `target` and the latest GraphQL `quest review` status's `targetUrl` does not match that target (handles two PRs sharing a head commit with different merge bases); or
   - fresh post-write upload/carry guards (`review-record.ts:826, 938`) need an exact history/ID check after posting a status.
3. Keep `POST /repos/:o/:r/statuses/:sha` on REST (GitHub exposes commit-status writes only on REST).
4. Preserve private-of-public fork isolation (coordinate with [kixel-ai/quest#1890](https://github.com/kixel-ai/quest/pull/1890) in `packages/cli/src/review-record.ts`) so fork attribution and cache bypass stay intact.
5. Add/update unit tests in `packages/cli/test/` verifying:
   - common-path `quest review` resolves push permission, PR body, base tip, and matching `quest review` status via GraphQL with zero REST `GET /repos/:o/:r`, `GET /pulls/:n`, or `GET /commits/:sha/statuses` calls; and
   - when two PRs share a head SHA with different merge bases (latest status's `targetUrl` belongs to the other PR), `newest(sha, from)` falls back to REST status history and finds the matching older status.
