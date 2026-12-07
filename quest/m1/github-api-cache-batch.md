# [M] Cut GitHub API load with metadata TTL caching and batched GraphQL status reads

## Goal

Reduce `quest`'s GitHub API request volume and latency by adding a 15-minute local disk TTL cache for non-authorization repository metadata (`GET /repos/:owner/:repo`) while keeping ETag revalidation on authorization/trust permission reads, and by adding multi-PR batched GraphQL queries (`HoldOwnership`, `ReviewTiers`, `pullRequest.author`) at multi-PR `quest status` callers instead of N+1 sequential per-PR calls.

Non-goals: caching authorization/collaborator-permission checks behind a TTL (which would let revoked write access count for the TTL window), caching mutable PR head/check/comment/merge-queue states without revalidation, duplicating fields `quest pr list` already fetches, or replacing GitHub as the forge.

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` after observing 23,478 GitHub API requests in 48h from one workstation alone, peaking at 2,030/hr with 13 `403` refusals, dominated by 1,695 `GET /repos/*` calls and 2,000+ sequential per-PR GraphQL calls):

- ✅ Add a 15-minute local TTL cache for advisory repository metadata (`GET /repos/:owner/:repo`) and batch per-PR GraphQL queries at multi-PR `quest status` callers.
- ✅ Keep ETag revalidation (no TTL bypass) on collaborator permission checks (`review-trust.ts:411`, `signals.ts:175`, `claims.ts`): a write-to-read downgrade returns `200 { permission: "read" }` rather than 403/404, so TTL caching permissions would allow a revoked reviewer's status to count at landing.

Implementation notes:

1. **Short-TTL disk cache for advisory metadata (`packages/core/src/github/client.ts`, `packages/cli/src/response-cache.ts`):**
   - Extend `CachedResponse` with a `cachedAt` timestamp and optional per-request `ttlMs` in `RequestOptions`.
   - When `now() - cachedAt < ttlMs`, return the cached response locally without a network round-trip.
   - Apply a 15-minute TTL only to non-authorization metadata reads such as `GET /repos/:owner/:repo` (keyed by token digest as `ResponseCache` already does). Leave `/collaborators/:name/permission` on conditional ETag revalidation so permission revocations take effect immediately.
2. **Batched GraphQL reads at multi-PR callers (`packages/core/src/github/hold.ts`, `review-trust.ts`, `status.ts`, `packages/cli/src/status.ts`):**
   - Keep `quest pr list`'s existing single paginated GraphQL sweep untouched (it already fetches author, hold, and raw head review status in one query).
   - Add multi-PR support to `quest status` (e.g., `quest status <pr>...` or a batch API used by coordinators) that fetches `HoldOwnership`, `ReviewTiers`, and `pullRequest.author` across multiple PRs in chunked aliased GraphQL queries (e.g., 15 to 25 PRs per query under GitHub's node limit) instead of 3N sequential calls, and update `assets/skills/run.md` to invoke `quest status` in batches where it checks multiple PRs per round.
3. **Verification:**
   - Add unit tests in `test/github.test.ts` covering TTL hit/expiry, verifying permission endpoints never bypass revalidation, and verifying batched GraphQL chunking/alias decoding.
   - Measure `github-requests/*.routes` counts before and after on a `quest pr list` + multi-PR `quest status` pass and record the reduction in PR `## Validation`.
