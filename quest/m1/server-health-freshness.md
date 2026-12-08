# [S] Expose server liveness and pipeline freshness health endpoints

## Goal

Add two read-only health endpoints to `packages/server` so external host monitoring can alert on silent pipeline failures without turning `kixel.quest` into an alert hub or exposing internal host data publicly:

1. **`GET /healthz` (unauthenticated):** Runs a minimal ClickHouse reachability ping and returns HTTP 200 (`ok`) or 503 (`unavailable`), with zero hostnames, counts, or internal details.
2. **`GET /api/health` (`QUEST_QUERY_TOKEN_SHA256` bearer auth):** Returns structured JSON freshness checks and HTTP 200 when healthy or 503 when degraded, covering:
   - **Always-on host heartbeat freshness:** Flags any configured always-on host (`QUEST_EXPECTED_HOSTS`, set in host configuration) whose latest heartbeat is older than 2 hours (default; configurable), while reporting other recently seen hosts' (e.g. laptops or intermittently powered workstations) last-seen timestamps as informational only so sleeping machines never trigger false 503s.
   - **GitHub webhook redelivery health:** Tracks both sweep API errors and the set of still-unresolved failed delivery GUIDs from `packages/server/src/redelivery.ts` (instead of logging failures only to stderr), degrading while either a sweep failed or any failed GUID has not yet observed a subsequent `status === "OK"` delivery.
   - **Cache hit-rate anomalies:** Compares recent remote task-cache and opted-in host cache hit rates (when sample volume meets a minimum floor) against their 7-day baseline and flags sharp drops that indicate cold-build regressions.

Non-goals: sending Discord webhooks, emails, or notifications from `packages/server` (preserves [the visibility epic](/quest/m0/visibility/README.md)'s no-alert-hub boundary); host-side polling timers or Cloudflare Access Bypass provisioning (tracked in host configuration).

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` of evals and pipeline confidence):

- **Health contract & auth.** ✅ Expose unauthenticated minimal `GET /healthz` (ClickHouse ping only) plus bearer-authenticated `GET /api/health` (same `QUEST_QUERY_TOKEN_SHA256` token digests as `/api/query`) returning structured freshness JSON with 200/503 status for host-configuration polling (rejected: SQL view + `quest query` only with no HTTP health route; adding Discord alerting inside `packages/server`; dropping freshness monitoring).

Implementation notes:

- Wire `GET /healthz` and `GET /api/health` in `packages/server/src/main.ts` (`routes()`), reusing `QueryConfig` (`packages/server/src/query.ts`, whose token digests come from `QUEST_QUERY_TOKEN_SHA256` parsed via `tokenDigests` in `packages/server/src/auth.ts`) and the read-only ClickHouse connection for `/api/health` (returning 401 without a valid bearer token and `Cache-Control: no-store`).
- Instrument `recovery()` and `redeliver()` in `packages/server/src/redelivery.ts` to expose in memory: latest sweep timestamp, sweep status (`ok` / `error` / `unconfigured`), consecutive sweep failure count, bounded last sweep error summary, and the count/GUIDs of unresolved failed deliveries (GUIDs with a failed attempt and no observed `status === "OK"` attempt in the sweep window). Because GitHub's `POST /app/hook/deliveries/:id/attempts` only enqueues a retry and can return 2xx while the webhook handler keeps failing, `/api/health` stays degraded (503) whenever either `sweepStatus === "error"` OR `unresolvedDeliveries > 0`, and clears back to healthy only after a sweep succeeds and observes zero unresolved failed GUIDs. When GitHub App credentials are not configured, mark webhook redelivery `unconfigured` (non-degrading) so local/dev servers stay healthy.
- Query ClickHouse in `/api/health` (bounded timeout, e.g. 5 s) for:
  - Latest heartbeat timestamps from `heartbeats`. Compare hosts listed in optional env `QUEST_EXPECTED_HOSTS` (comma-separated always-on host names provisioned by host configuration) against the staleness threshold (default 120 minutes, overridable by query param or env), degrading only when an expected always-on host is missing or stale; include other hosts active in the last 7 days as informational entries so laptops/workstations going to sleep never page. When `QUEST_EXPECTED_HOSTS` is unset, report all recent hosts as informational and never fail the `heartbeats` check.
  - Recent (e.g. last 6h) vs 7-day baseline hit rates from remote task cache events and host cache counters, requiring a minimum lookup floor so low-traffic nights never false-page.
- Return a stable, self-describing JSON shape (`{ ok, checkedAt, checks: { clickhouse, heartbeats, webhookRedelivery, cacheHitRate } }`) with HTTP 200 when `ok === true` and HTTP 503 when any enabled check is degraded.
- Update `packages/server` documentation / env comments and `README.md` if applicable; keep host-configuration Access Bypass, `QUEST_EXPECTED_HOSTS`, and alerting rules in the host-configuration repository (follow-up issue filed there).

Tests: integration tests against throwaway ClickHouse (`packages/server/test/clickhouse.ts`) verifying: `/healthz` returns 200 when ClickHouse responds and 503 when unreachable without auth or internal details; `/api/health` returns 401 without a valid `QUEST_QUERY_TOKEN_SHA256` bearer token, 200 when expected hosts/redelivery/caches are healthy, and 503 with structured diagnostics on (a) a configured `QUEST_EXPECTED_HOSTS` host whose heartbeat is >2h old or absent while an unconfigured host silent >2h stays informational and returns 200, (b) a failing `redelivery` sweep OR a sweep that successfully enqueues retries for still-unresolved failed GUIDs (clearing back to 200 only after a later sweep observes those GUIDs with `status === "OK"`), and (c) a sharp cache hit-rate drop above the minimum lookup floor (while staying 200 below the floor).

## Related

- [Pivot kixel.quest to a ClickHouse visibility and metrics layer](/quest/m0/visibility/README.md) - visibility architecture and no-alert-hub boundary
- [Add CLI-to-server wire-skew check and end-to-end ClickHouse/cache gate smoke test](/quest/m1/server-wire-skew-and-e2e.md) - pre-merge wire-contract companion
- [Opt-in host metrics and cache CPU-savings telemetry](/quest/m1/host-metrics/README.md) - host cache counters read by `/api/health`
