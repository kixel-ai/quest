# [M] Cut GitHub API load with metadata TTL caching and batched GraphQL reads

## Goal

Reduce `quest`'s GitHub API request volume and latency by adding a 15-minute local disk TTL cache for near-static repository and collaborator-permission metadata, and by batching per-PR GraphQL queries (`HoldOwnership`, `ReviewTiers`, `pullRequest.author`) across open PRs in `quest pr list` and `quest status` passes.

Non-goals: caching mutable PR head, check, comment, or merge-queue states without revalidation, or replacing GitHub as the forge.

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` after observing 23,478 GitHub API requests in 48h from one workstation alone, peaking at 2,030/hr with 13 `403` refusals, dominated by 1,695 `GET /repos/*`, 547 `collaborators/*/permission`, and 2,000+ per-PR GraphQL calls):

- ✅ Use a 15-minute local TTL for both `GET /repos/:owner/:repo` metadata and `GET /repos/:owner/:repo/collaborators/:user/permission` checks (invalidated/bypassed immediately on 403/404 or write failure), plus batched GraphQL PR reads (rejected: ETag-only revalidation on collaborator permissions).

Implementation notes:

1. **Short-TTL disk cache (`packages/core/src/github/client.ts`, `packages/cli/src/response-cache.ts`):**
   - Extend `CachedResponse` with a `cachedAt` timestamp and optional per-request `ttlMs` in `RequestOptions`.
   - When `now() - cachedAt < ttlMs`, return the cached response locally without hitting the network (saving both round-trip latency and conditional-request load).
   - Apply a 15-minute TTL to `GET /repos/:owner/:repo` and `GET /repos/:owner/:repo/collaborators/:user/permission` (keyed by token digest as `ResponseCache` already does). Evict or bypass the cached entry on any write refusal / `403` / `404` so permission downgrades take effect cleanly.
2. **Batched GraphQL reads (`packages/core/src/github/hold.ts`, `review-trust.ts`, `status.ts`, `view.ts`):**
   - Batch `HoldOwnership`, `ReviewTiers`, and `pullRequest.author` queries using GraphQL aliases (chunked safely under GitHub's node limit, e.g., 15 to 25 PRs per query) when `quest pr list` or multi-PR `quest status` inspects open PRs, reusing one query instead of 3N sequential GraphQL calls.
   - Preserve exact fallback behavior when a single PR is queried.
3. **Verification:**
   - Add unit tests in `test/github.test.ts` covering TTL hit, expiry, write-error invalidation, and batched GraphQL chunking/alias decoding.
   - Measure `github-requests/*.routes` counts before and after on a `quest pr list` + multi-PR `quest status` pass and record the reduction in PR `## Validation`.
