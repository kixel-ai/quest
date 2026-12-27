# [M] Enforce server endpoint auth and rate-limit specs, wire push-check failover, and fix OIDC 502s

## Goal

Eliminate silent unauthenticated/unadmitted endpoint escape hatches in `packages/server` (starting with `POST /ingest/alerts`), wire pooled GitHub App push-check failover across every endpoint (not only `GET /ingest/github-token`), fix `packages/protocol/src/oidc.ts` unknown-`kid` 502/503 outages and JWKS refresh races, and bound `pool()` queues (`#2792`, `#2764`, `#2734`, `#2551`, `#2667`).

Non-goals: ClickHouse table partitioning or refreshable MVs ([`clickhouse-compaction-partitions-ttls-and-mvs.md`](/quest/m1/scaling/clickhouse-compaction-partitions-ttls-and-mvs.md)), retiring `/ingest/decisions` or `/ingest/quota` ([`retire-server-decisions-turns-and-quota.md`](/quest/m1/slim-quest/retire-server-decisions-turns-and-quota.md)), or changing Cloudflare Access policies.

## Plan

Implementation:
- **Mandatory endpoint admission & rate-limit declarations (`packages/server/src/endpoint.ts`, `packages/server/src/endpoints/alerts.ts`, `packages/server/src/ingest.ts`, `packages/server/src/shared/limits.ts`):**
  - Remove the silent `open()` escape hatch from `EndpointSpec` so every ingest endpoint explicitly declares its admission policy (repository push-access check, dedicated sender token list, or explicitly documented host-scoped exception) and rate-limit policy.
  - Gate `POST /ingest/alerts` (`packages/server/src/endpoints/alerts.ts:11`) on repository push access (via `checkAdmission`) or a dedicated alert-receiver token list (analogous to `QUEST_QUEUE_SENDER` / `QUEST_TASK_CACHE_EVENTS_TOKEN_SHA256`) so arbitrary static workstation tokens cannot forge or suppress (`action: "resolved_ops"`) live escalations across repositories.
  - Add per-token rate limiting to live-GitHub ingest routes (`POST /ingest/pr-state`, `GET /ingest/github-token`, `GET /ingest/repositories`) and add a bounded max waiter queue + `AbortSignal` cancellation to `pool()` (`packages/server/src/shared/limits.ts:4-19`).
- **Wire GitHub push-check failover everywhere (`packages/server/src/admission.ts:63-135`, `packages/server/src/shared/github.ts:210-245`, `packages/server/src/shared/read-token-pool.ts:304-328,392-395`):**
  - Include `name: string` on `Admitted` (already selected by `repositories()` at `admission.ts:52`) and pass `repositoryName` on every `pushAccess()` and `writerAccess()` call, decoupled from a `reportExhausted` boolean that only the token broker uses to rethrow `AllAppsExhaustedError` as HTTP 429.
  - In `packages/server/src/shared/github.ts:224-226`, treat GitHub's `"triage"` repository permission as `false` (403/422) rather than throwing a 503 retry loop.
  - Track `core` REST vs `graphql` exhaustion cooldowns separately in `read-token-pool.ts:304-328` so exhausted `core` Apps are skipped instead of hammered on every `canPush` request.
  - Fix `read-token-pool.ts:392-395` so `count > 1` counts Apps *covering the requested repository* rather than `apps.length > 1`, preventing HTTP 503 when the lone App installed on a repo has a rejection-cooldown token while uninstalled Apps exist in the pool.
- **Fix OIDC verifier unknown-`kid` 502/503s and concurrency (`packages/protocol/src/oidc.ts:80-130`, `packages/server/src/access.ts`, `packages/server/src/ingest.ts`):**
  - Separate `lastSuccessAt` from `lastFailureAt` in `oidc.ts:106-126`: when JWKS was fetched successfully within `KEYS_RETRY` and does not contain `kid`, throw `Refused` (HTTP 401) rather than `Unavailable` (HTTP 502/503) so forged random-`kid` JWTs cannot pollute 5xx monitors or pin `triedAt` to stall real key rotations.
  - Coalesce concurrent in-flight JWKS fetches in long-lived servers (optionally opt-in or safe per isolate) and skip non-`sig` / non-`RS256` / malformed JWK entries (`oidc.ts:85-94`) instead of failing the entire JWKS refresh.
- **Verification:**
  - Unit and integration tests in `packages/server/test/` and `packages/protocol/test/` covering: unprivileged token rejected (422/403) on `POST /ingest/alerts` for another repo, push-check failover onto a second pooled App for `POST /ingest/pr-state` and `/ingest/*` writes when the primary App's core quota is exhausted, `"triage"` permission returning 403/422 (not 503), covering-App fallback in `read-token-pool.ts` when extra Apps are uninstalled, bogus-`kid` JWT returning 401 (not 502/503) without blocking real key rotation, non-RS256 JWK skipping, and `pool()` queue cap + abort handling.
  - Run `just check` (including `server-skew`) and `just test`.

## Related

- [Compact quest_snapshots, partition hot ClickHouse tables with TTLs, and back ui_* views with Materialized Views](/quest/m1/scaling/clickhouse-compaction-partitions-ttls-and-mvs.md) - complementary server scaling work
- [Remove server support for decisions, turns, and empty polls once no host sends them](/quest/m1/slim-quest/retire-server-decisions-turns-and-quota.md) - retires legacy `/ingest/decisions`
