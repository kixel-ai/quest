# [M] Shared read-through GitHub GET cache on kixel.quest

## Goal

Serve read-only GitHub REST `GET` requests for admitted repositories through a shared read-through cache endpoint (`GET /github/*`) on `kixel.quest`, backed by the server's GitHub App installation token and shared ETag/TTL + single-flight caching across every host, with transparent fallback to direct `api.github.com` reads for external repositories or when `kixel.quest` is unconfigured or unreachable.

## Plan

1. **Server (`packages/server`):**
   - Add `GET /github/*` authenticated with the host's existing `kixel.quest` bearer token (`QUEST_INGEST_TOKEN` / `QUEST_QUERY_TOKEN` in `packages/server/src/auth.ts`). Reject any non-`GET` method with `405` so `kixel.quest` stays strictly read-only.
   - Allowlist repository-scoped read routes (`/repos/:owner/:repo...` and `/repositories/:id`), rejecting `/security-advisories` and any repository not in `app_repositories` (`admitted = true`) with `404` so callers fall back directly to GitHub (never serving private-of-public forks or arbitrary external repos, matching [kixel-ai/quest#1890](https://github.com/kixel-ai/quest/pull/1890)).
   - Execute upstream fetches with the server's GitHub App installation token (`packages/server/src/shared/github.ts`, separate 5,000–15,000/hr bucket), keyed by `(path, query, accept)` with bounded memory/disk LRU storage, `If-None-Match` ETag revalidation, and in-flight single-flight deduplication so concurrent calls across hosts issue one upstream request.
   - Serve immutable Git objects (`/git/commits/:sha`, `/git/trees/:sha`, `/git/blobs/:sha` where `:sha` is 40-hex) and 40-hex SHA-to-SHA `/compare/:sha1...:sha2` responses directly from cache without revalidation once cached.
   - Wire `POST /webhooks/github` (`packages/server/src/shared/webhook.ts`) to bump a per-repository/PR generation or invalidate affected cached entries on `push`, `pull_request`, `pull_request_review`, `issue_comment`, and `status` deliveries so mutable reads revalidate promptly while idle repos serve hot cache entries.
   - Expose cache hit/miss and upstream quota telemetry in `/api/health` / ClickHouse (matching existing server patterns) without leaking tokens or response bodies in logs.

2. **CLI (`packages/core/src/github/client.ts`, `packages/cli/src/github.ts`):**
   - Route eligible `GitHubReader` `GET` calls (skipping authorization-sensitive reads that check a specific user's permissions, `/security-advisories`, and private-of-public forks) through `${kixelUrl}/github/...` when a `kixel.quest` token is configured.
   - On `404` (unadmitted repo), `401`/`403`, `5xx`, or network/timeout errors, fall back transparently to direct `api.github.com` on the CLI's own token without breaking one-shot commands.
   - Keep `github-requests.ts` route attribution distinct for server-cached hits vs direct GitHub calls so fleet telemetry measures the reduction.

3. **Tests:**
   - Unit and integration tests in `packages/server` covering auth rejection, non-GET `405`, unadmitted-repo `404`, `/security-advisories` refusal, single-flight dedup, ETag `304` reuse, permanent immutable-SHA caching, and webhook invalidation.
   - CLI tests in `packages/core` / `packages/cli` verifying cache hit passthrough and clean fallback to direct `api.github.com` on `404`/`5xx`/network errors.
