# [S] Cache /api/health, decouple CLI runaway signal, and bound dashboard fan-out

## Goal

Stop every plain `quest pr status` and `quest records flush` across 50+ hosts from firing 16 uncached parallel ClickHouse queries against `GET /api/health`, eliminate `/dashboard/attention`'s semaphore bypass, and remove the 16-repository cap that returns `503 dashboard busy` on `/dashboard/project`.

Non-goals: redesigning dashboard UI tabs or changing `/api/health`'s JSON contract or 503 degradation semantics.

## Plan

- **Singleflight `/api/health` cache (`packages/server/src/health.ts`, `packages/server/src/main.ts`)**:
  - Add a short in-memory singleflight cache (e.g., 45–60s TTL) for default `GET /api/health` requests (keyed by effective `staleMinutes`), backed by a background refresh timer when the server runs so concurrent callers share one evaluation instead of firing 16 parallel ClickHouse queries per request. Keep explicit test/override invocations (e.g. injected signals or non-default `?stale=`) accurate and bounded.
- **Lightweight runaway endpoint for CLI callers (`packages/server/src/health.ts`, `packages/server/src/main.ts`, `packages/cli/src/telemetry/health.ts`)**:
  - Serve `GET /api/runaways` (protected by the same query bearer token) returning only the cached `{ count, sessions }` runaway-session slice without evaluating the other 15 freshness/anomaly checks.
  - Update `runawaySessionSignal()` in `packages/cli/src/telemetry/health.ts` to read `/api/runaways` first and fall back cleanly to `/api/health` on HTTP 404 for rolling compatibility with older servers.
- **Bound dashboard concurrency & repo cache (`packages/server/dashboards/server.ts`)**:
  - Feed `/dashboard/attention`'s 7 anomaly detectors (`spendAnomaly`, `escapeRate`, `cacheHitRate`, `runawaySessions`, `unpricedModels`, `alertEscalations`, `workflowRedStreaks`) from the shared singleflight health cache instead of bypassing the dashboard's 3-slot semaphore with 11 extra direct ClickHouse queries per refresh.
  - Replace the hardcoded 16-entry `projects.size >= 16` ceiling on `/dashboard/project?repo=...` with a proper LRU cache sized for 100+ active repositories (e.g., 256 entries with oldest-entry eviction regardless of in-flight count on unrelated repos, coalescing duplicate in-flight loads per repo).
  - Route `/reports/*` through the dashboard concurrency semaphore with a short singleflight TTL cache so repeated report requests cannot pile unbounded uncached queries onto ClickHouse.
- **Verification**:
  - Add concurrency/singleflight tests in `packages/server/test/health.test.ts` and `packages/server/test/dashboard.test.ts` verifying that $N$ simultaneous `/api/health`, `/api/runaways`, `/dashboard/attention`, `/dashboard/project` (>16 distinct repos), and `/reports/*` requests coalesce into one ClickHouse pass per key, plus CLI tests in `packages/cli/test/` for `/api/runaways` with 404 fallback.
  - Run `just check` and `just test`.

## Related

- [Buffer ClickHouse writes, deduplicate repository_names, cache pr-state push checks, and move webhook tree sync off-thread](/quest/m0/scaling/server-ingest-batching-and-auth-cache.md) - protects ClickHouse write path alongside these read-path bounds
- [Compact quest_snapshots, partition hot ClickHouse tables with TTLs, and back ui_* views with Materialized Views](/quest/m1/scaling/clickhouse-compaction-partitions-ttls-and-mvs.md) - speeds up the underlying `ui_ingestion_health` and anomaly queries
