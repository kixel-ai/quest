# [S] Consolidate quest review preflight reads into GraphQL

## Goal

Move `quest review`'s read-only preflight lookups (`GET /repos/:o/:r`, `GET /pulls/:n`, and `GET /commits/:sha/statuses` in `packages/cli/src/review-record.ts` and `packages/cli/src/review.ts`) into a single 1-point GraphQL query so `quest review` cuts its ~31.5k/week charged `core` REST reads across the fleet onto the 80–95% free GraphQL bucket.

## Plan

1. Replace the separate REST reads in `packages/cli/src/review-record.ts` (PR lookup, `body()`, `latest()`, and `permissions.push` check) and `packages/cli/src/review.ts` with one GraphQL query reading `repository(owner, name)` (`id`, `viewerPermission`, `isPrivate`, `isFork`, `parent { isPrivate }`), `pullRequest(number)` (`body`, `baseRefName`, `headRefOid`, `author { login }`), and the head commit's `status { contexts }` (or `context(name: "quest review")`) plus `base` branch target OID.
2. Keep `POST /repos/:o/:r/statuses/:sha` on REST (GitHub exposes commit-status writes only on REST), and retain REST pagination fallback on `/commits/:sha/statuses` only when a head commit has more status contexts than the GraphQL query returns.
3. Preserve private-of-public fork isolation (coordinate with [kixel-ai/quest#1890](https://github.com/kixel-ai/quest/pull/1890) in `packages/cli/src/review-record.ts`) so fork attribution and cache bypass stay intact.
4. Add/update unit tests in `packages/cli/test/` verifying `quest review` resolves push permission, PR body, and existing `quest review` status via GraphQL without issuing REST `GET /repos/:o/:r`, `GET /pulls/:n`, or `GET /commits/:sha/statuses` calls in the common path.
