# [S] Expose server liveness and pipeline freshness health endpoints

## Goal

Add two read-only health endpoints to `packages/server` so external host monitoring can alert on silent pipeline failures without turning `kixel.quest` into an alert hub or exposing internal host data publicly:

1. **`GET /healthz` (unauthenticated):** Runs a minimal ClickHouse reachability ping and returns HTTP 200 (`ok`) or 503 (`unavailable`), with zero hostnames, counts, or internal details.
2. **`GET /api/health` (`QUEST_QUERY_TOKEN` bearer auth):** Returns structured JSON freshness checks and HTTP 200 when healthy or 503 when degraded, covering:
   - **Active-host heartbeat freshness:** Flags any host that sent a heartbeat within the last 7 days whose latest heartbeat is older than 2 hours.
   - **GitHub webhook redelivery health:** Tracks the latest sweep state and unresolved failure count/last error from `packages/server/src/redelivery.ts` (instead of logging failures only to stderr) and flags unresolved redelivery failures.
   - **Cache hit-rate anomalies:** Compares recent remote task-cache and opted-in host cache hit rates (when sample volume meets a minimum floor) against their 7-day baseline and flags sharp drops that indicate cold-build regressions.

Non-goals: sending Discord webhooks, emails, or notifications from `packages/server` (preserves [the visibility epic](/quest/m0/visibility/README.md)'s no-alert-hub boundary); host-side polling timers or Cloudflare Access Bypass provisioning (tracked in host configuration).

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` of evals and pipeline confidence):

- **Health contract & auth.** ✅ Expose unauthenticated minimal `GET /healthz` (ClickHouse ping only) plus `QUEST_QUERY_TOKEN`-authenticated `GET /api/health` returning structured freshness JSON with 200/503 status for host-configuration polling (rejected: SQL view + `quest query` only with no HTTP health route; adding Discord alerting inside `packages/server`; dropping freshness monitoring).

Implementation notes:

- Wire `GET /healthz` and `GET /api/health` in `packages/server/src/main.ts` (`routes()`), reusing `QueryConfig`'s `QUEST_QUERY_TOKEN` bearer check (`packages/server/src/auth.ts`) and read-only ClickHouse connection for `/api/health` (returning 401 without a valid bearer token and `Cache-Control: no-store`).
- Instrument `recovery()` in `packages/server/src/redelivery.ts` to expose its latest sweep timestamp, status (`ok` / `error` / `unconfigured`), consecutive failure count, and bounded last error summary in memory so `/api/health` reports unresolved webhook redelivery failures directly. When GitHub App credentials are not configured, mark webhook redelivery `unconfigured` (non-degrading) so local/dev servers stay healthy.
- Query ClickHouse in `/api/health` (bounded timeout, e.g. 5 s) for:
  - Hosts active in the last 7 days (`heartbeats`) whose `max(at)` is older than 2 hours (configurable via query parameter or server env default, e.g. `maxHeartbeatAgeMinutes=120`).
  - Recent (e.g. last 6h) vs 7-day baseline hit rates from remote task cache events and host cache counters, requiring a minimum lookup floor so low-traffic nights never false-page.
- Return a stable, self-describing JSON shape (`{ ok, checkedAt, checks: { clickhouse, heartbeats, webhookRedelivery, cacheHitRate } }`) with HTTP 200 when `ok === true` and HTTP 503 when any enabled check is degraded.
- Update `packages/server` documentation / env comments and `README.md` if applicable; keep host-configuration Access Bypass and alerting rules in the host-configuration repository (follow-up issue filed there).

Tests: integration tests against throwaway ClickHouse (`packages/server/test/clickhouse.ts`) verifying: `/healthz` returns 200 when ClickHouse responds and 503 when unreachable without auth or internal details; `/api/health` returns 401 without `QUEST_QUERY_TOKEN`, 200 when hosts/redelivery/caches are healthy, and 503 with structured diagnostics on (a) a stale active host (>2h old heartbeat while seen in last 7d, ignoring hosts silent >7d), (b) a failing `redelivery` sweep (clearing back to 200 once a subsequent sweep succeeds), and (c) a sharp cache hit-rate drop above the minimum lookup floor (while staying 200 below the floor).

## Related

- [Pivot kixel.quest to a ClickHouse visibility and metrics layer](/quest/m0/visibility/README.md) - visibility architecture and no-alert-hub boundary
- [Add CLI-to-server wire-skew check and end-to-end ClickHouse/cache gate smoke test](/quest/m1/server-wire-skew-and-e2e.md) - pre-merge wire-contract companion
- [Opt-in host metrics and cache CPU-savings telemetry](/quest/m1/host-metrics/README.md) - host cache counters read by `/api/health`
