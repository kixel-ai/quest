# [L] Deduplicating GitHub API proxy on kixel.quest

## Goal

All `quest` and agent `gh` GitHub REST and GraphQL API calls for our organizations route through `kixel.quest` (configured via `quest login` and `quest agent` using the operator's `quest` bearer token), protecting hourly REST and GraphQL quotas through four layers:

1. **Allowlisted webhook-index-first reads:** serve only requests on a strict allowlist whose response fields the webhook-fed `Repository` Durable Object index fully covers (such as `quest`'s own `/forge` reads), bypassing stale entries after writes; every other `gh` REST or GraphQL request falls through to the upstream cache or passthrough paths so callers never receive truncated or synthesized GitHub objects.
2. **Credential-partitioned singleflight + ETag/304 cache via `Shared` (with binary passthrough):** route eligible single-repository JSON/text proxy reads through `Shared.fetch` (`src/shared.ts`, running directly over plain `spend.send` as the sole owner of upstream ETag/304 revalidation so `304 Not Modified` costs zero GitHub quota), while streaming binary/artifact downloads directly outside the text cache. Partition both cached responses and in-flight coalescing keys strictly by upstream credential scope (`installation:<id>` vs `user:<person_id>`). Use the installation token only for allowlisted viewer-independent reads while above reserve, falling back to the caller's own GitHub token when reserve is low; always send viewer-dependent reads (such as `viewerPermission`, `GET /rate_limit`, `/user*`) on the caller's credential. Evaluate client conditional headers (`If-None-Match`, `If-Modified-Since`) and pagination safety at the proxy boundary.
3. **Org-authorized GraphQL read deduplication (with multi-repo passthrough):** resolve and authorize every target repository (including node-ID queries) against the caller's verified allowed orgs before proxying on either credential; coalesce in-flight identical single-repository read-only `POST /graphql` queries within the same credential scope and cache webhook-invalidated short-TTL answers, while bypassing caching and coalescing for multi-repository queries.
4. **Proxied writes with synchronous invalidation:** forward writes (`POST`, `PATCH`, `PUT`, `DELETE`, and GraphQL mutations) on the caller's own GitHub token after verifying the target repository belongs to an org the caller is authorized for, and synchronously mark affected index rows stale and call `Shared.drop` BEFORE acknowledging mutation success so immediate read-after-write calls never observe stale cached or indexed state.

Cache hit rates (index hit, 304 hit, coalesced hit, live miss) are recorded beside `src/spend.ts` quota metrics so quota savings are measurable.

Non-goals: proxying git smart HTTP or issuing ephemeral single-repo job secrets without a user token (owned by [GitHub forwarder](/quest/m1/forwarder.md), which extends this proxy in `m1`).

## Plan

Decided 2026-11-29 (maintainer, `/quest-plan` operator audit after dropping the hosted Git forge):

- ✅ Add a deduplicating GitHub API proxy in `m0` covering `quest` and agent `gh` traffic (index-first reads, ETag/304 + singleflight coalescing, GraphQL read dedup, write invalidation) (rejected: deferring all proxying to `m1/forwarder.md`; relying only on existing `/forge` reads).

Design and safety notes:

- **Strict org authorization for both installation and OAuth requests:** require a valid org-scoped `quest login` bearer token (internal only) and resolve and authorize every target repository (including GraphQL node-ID queries via known repo/node mapping or pre-resolution) against the caller's verified org memberships BEFORE proxying reads or writes with either credential. Refuse or bypass the proxy cleanly when target scope cannot be established, so an operator with outside-collaborator access to another org's repo never reaches it through the proxy.
- **Credential-scoped caching and viewer-independent allowlist:**
  - Use the installation token ONLY for an explicit allowlist of viewer-independent reads while `src/spend.ts` shows reserve headroom (falling back cleanly to the caller's OAuth token when low, aligning with `kixel-ai/quest`'s `forge-spent-reads`).
  - Always send viewer-dependent reads (`gh repo view --json viewerPermission`, `GET /rate_limit`, `/user*`, user-scoped GraphQL) on the caller's own credential.
  - Key both cached responses and in-flight singleflight entries by upstream credential scope (`installation:<id>` vs `user:<person_id>`), sharing responses across operators ONLY when the response is caller-independent on the installation credential.
- **Reuse `Shared.fetch` and `Shared.drop` (`src/shared.ts`) with single-layer revalidation and binary safety:**
  - Route eligible single-repository text/JSON proxy reads through `Shared.fetch` (extending it with credential-scope keying) and mutation/webhook invalidations through `Shared.drop` instead of building a second in-flight map in `src/cache.ts`, so `/forge` readers and proxied `gh` calls coalesce into one upstream request and share invalidations.
  - **Single ETag-revalidation owner:** run `Shared.fetch` directly over the plain upstream GitHub client (`spend.send`), never wrapping `Cache.fetch` (which throws at `src/cache.ts:58` when `Shared` sends `If-None-Match` after `Shared.drop` marks an entry stale), so only one cache layer owns upstream ETag revalidation.
  - **Preserve binary responses:** `Shared.fetch` (`src/shared.ts:216,297`) decodes bodies via `res.text()`, which corrupts non-UTF-8 bytes such as raw binary repo contents and Actions artifact ZIP downloads. Restrict `Shared.fetch` strictly to known JSON/text responses (or store `ArrayBuffer` bytes intact) and stream binary/download responses directly outside the text cache.
  - **Multi-repository GraphQL queries:** bypass response caching and singleflight coalescing for GraphQL queries that resolve to more than one repository (still enforcing org authorization on every resolved repository), so a write to repository B never leaves a stale multi-repo answer cached under repository A.
- **Handle client conditional GETs and pagination safely at the proxy boundary:**
  - Strip incoming client `If-None-Match` and `If-Modified-Since` headers before calling upstream caching layers, then evaluate the client validator at the proxy boundary against the selected response: give `If-None-Match` precedence over `If-Modified-Since`, and evaluate `If-Modified-Since` against `Last-Modified` (never against `ETag`).
  - **Preserve pagination metadata (`Link`):** never answer `304 Not Modified` when a full bare list page's body ETag cannot prove pagination is unchanged (`src/shared.ts:278-292`); return the full `200` response (or key the issued validator on both ETag and `Link`) so clients like the pinned CLI never miss a newly appended page.
- **Synchronous write invalidation (cache + index):** before returning a proxied mutation's response, call `Shared.drop` for matching repo keys AND mark the affected `Repository` DO index rows stale (bypassing index-first reads for that PR/ref until the index refreshes or the webhook lands) so read-after-write sees the mutation immediately.
- **Client wiring:** point `quest` and `quest agent` child `gh` environments at the proxy endpoint (once in the monorepo, or via `quest` CLI config), bypassing the proxy for repositories outside our allowed orgs.

Tests: two concurrent identical viewer-independent REST `GET`s (including one via `/forge` and one via the proxy) issue one upstream GitHub request through `Shared.fetch`; a cached GET followed by `Shared.drop` and another GET revalidates cleanly via single-layer upstream revalidation without throwing; a repeated `GET` hits ETag `304` and spends zero quota; conditional `GET`s with `If-None-Match`, date-only `If-Modified-Since` against `Last-Modified`, and both headers (`If-None-Match` winning) work cleanly, while a full bare page whose `Link` header gained a next page returns `200` with the new `Link` instead of a stale `304`; raw non-UTF-8 file contents and Actions artifact ZIP downloads stream through intact without UTF-8 corruption; two operators falling back to OAuth tokens never join each other's in-flight read or share cached responses; viewer-dependent reads (`viewerPermission`, `GET /rate_limit`) always use the caller's credential; single-repo GraphQL queries coalesce and invalidate on writes while multi-repo GraphQL queries authorize every resolved repository and bypass caching; a proxied mutation runs on the caller's token and synchronously marks affected index rows stale and drops cached entries before returning so an immediate read sees the update; a caller from `moq-dev` (not in `kixel-ai`) is refused access to `kixel-ai` repositories.

## Required

- [Cut the reconcile's idle GitHub reads](/quest/m0/reconcile-reads.md) - eliminates idle sweep quota drain on the same installation token

## Related

- [GitHub quota](/quest/m0/github-quota.md) - tracks hourly REST and GraphQL headroom against this proxy's cache hit rate
- [GitHub forwarder](/quest/m1/forwarder.md) - extends this proxy in `m1` with ephemeral per-job single-repo credentials and git smart-HTTP forwarding
