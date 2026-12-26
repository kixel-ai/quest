# [M] Add webhook-invalidated single-flight PR snapshot cache on kixel.quest

## Goal

Add a single-flight, webhook-invalidated GitHub PR and check-state read-through cache endpoint (`POST /ingest/pr-snapshots`) on `kixel.quest` backed by `readTokenPool`, so multiple hosts sweeping the same admitted repositories share one cached GitHub fetch instead of multiplying GraphQL traffic linearly with fleet size.

Non-goals: reviving a persistent ClickHouse/D1 GitHub mirror or `gh` mutation proxy (rejected in [docs/decisions/2026-12-01-clickhouse-visibility.md](../../../docs/decisions/2026-12-01-clickhouse-visibility.md)), storing GitHub PR bodies/diffs in ClickHouse, or changing CLI callers (owned by [Adopt kixel.quest PR snapshot cache in CLI next, status, and list](/quest/m1/scaling/cli-pr-snapshot-cache.md)).

## Plan

Decided 2026-12-26 (maintainer, `/quest-plan` GitHub quota resilience): ✅ build an ephemeral, in-memory, single-flight, webhook-invalidated read-through cache on `kixel.quest` in `quest/m1/scaling/`, split into server cache (`[M]`) and CLI adoption (`[M]`) (rejected: a full ClickHouse webhook-materialized PR mirror; deferring shared read coalescing; placing in `m0` ahead of immediate pool/CLI fixes).

Scope boundary vs. `docs/decisions/2026-12-01-clickhouse-visibility.md`: that decision dropped a persistent Cloudflare D1/ClickHouse GitHub mirror and `gh` write proxy; this endpoint stores nothing in ClickHouse, proxies zero writes/mutations, fails open to direct brokered CLI reads, and acts purely as an ephemeral in-memory read coalescer over the server's existing `readTokenPool` (matching `GET /ingest/github-token`'s broker trust boundary). Add a narrow new dated decision record under `docs/decisions/` linking `2026-12-01-clickhouse-visibility.md` under `Supersedes:` per `quest/README.md` (leaving the 2026-12-01 file's text untouched) when implementing.

Implementation:

- **Protocol contract (`packages/protocol/src/pr-snapshots.ts`, `packages/protocol/src/ingest.ts`)**:
  - Define `POST /ingest/pr-snapshots` accepting authenticated requests for either a repository's open PR summary list (`openPullRequests` shape) or a bounded batch of `(repositoryId, number)` status + changed-files snapshots (matching the exact fields `packages/github/src/status.ts` and `packages/github/src/files.ts` read).
  - Return the cached/fresh snapshot payload alongside `fetchedAt` and cache hit/miss metadata so callers and diagnostics can verify coalescing.
- **Broker-only authentication & strict authorization (`packages/server/src/endpoints/pr-snapshots.ts`, `packages/server/src/auth.ts`, `packages/server/src/registry.ts`)**:
  - Accept **only** broker tokens (`QUEST_GITHUB_BROKER_TOKENS`, never telemetry ingest tokens, preserving `packages/server/src/auth.ts:86-90` and `docs/pull-requests.md:251`), and answer `404` for unadmitted repositories, repositories outside the broker token's `repositories` (`repos=`) scope, and callers who cannot push (`writerAccess(..., fresh: true)` mapped `403` -> `404`, matching `githubReadToken` at `packages/server/src/ingest.ts:244-246` and `docs/pull-requests.md:255-257` so none reveals which private repositories the App covers).
- **Generation-guarded single-flight read-through cache (`packages/server/src/endpoints/pr-snapshots.ts`, `packages/server/src/shared/read-token-pool.ts`)**:
  - Maintain a bounded in-memory LRU cache keyed by `(repositoryId, kind, number?)` with a short fallback TTL (30–60s) so missed webhooks self-heal automatically, plus a secondary index mapping `(repositoryId, headSha) -> Set<number>` for commit-keyed invalidation.
  - Maintain a monotonic generation number per key (and per repository) bumped on every invalidating webhook. Coalesce concurrent misses via single-flight `flights`, and neither store into the cache nor let newer callers join a fetch started under an older generation — preventing an in-flight read from caching stale data after a concurrent push/webhook.
  - Fetch upstream via `readTokenPool` for round-robin App quota rotation and rate-limit failover.
- **Webhook invalidation (`packages/server/src/shared/webhook.ts`, `docs/telemetry.md`)**:
  - Bump generation and evict affected entries immediately on `pull_request`, `pull_request_review`, `issue_comment`, and `push` (by repository + PR number / open-list), and on `status`, `check_run`, and `check_suite` by looking up `(repositoryId, headSha)` in the head-SHA index (handling `status` payloads that name no PR number and check events on fork PRs with an empty `pull_requests` list).
  - Document the additional GitHub App webhook subscriptions (`check_run`, `check_suite`, `status`, `issue_comment`) in `docs/telemetry.md`; `server-ingest-batching-and-auth-cache.md` is required first so restart redelivery (`redelivery.ts`) persists its watermark instead of paginating 3 days of high-volume check/status deliveries on every boot.
- **Verification**:
  - Unit and integration tests in `packages/server/test/` covering: telemetry ingest tokens rejected (`401`), unadmitted repositories / out-of-scope `repos=` broker tokens / non-writers all answered identically with `404` (hiding private repository presence), single-flight coalescing across concurrent callers, generation guard preventing stale in-flight fetches from populating cache after a mid-flight webhook, immediate eviction by PR number (`pull_request`, `pull_request_review`, `issue_comment`) and by `headSha` (`status`, `check_run`, `check_suite` with empty `pull_requests`), fallback TTL expiry, bounded LRU eviction, and `readTokenPool` failover.
  - Run `just check` and `just test`.

## Required

- [Buffer ClickHouse writes, deduplicate repository_names, cache pr-state push checks, and move webhook tree sync off-thread](/quest/m0/scaling/server-ingest-batching-and-auth-cache.md) - persists the `redelivery.ts` watermark before subscribing to high-volume `check_run`/`check_suite`/`status`/`issue_comment` webhooks

## Related

- [Adopt kixel.quest PR snapshot cache in CLI next, status, and list](/quest/m1/scaling/cli-pr-snapshot-cache.md) - CLI consumer of `POST /ingest/pr-snapshots`
