# [S] Contract the host-metrics wire to gate runs and admission waits once slim senders roll out

## Goal

Delete the retired `spec`, `rollups`, `cacheScrapes`, and `cacheSavings` wire parsers and ingestion mappers from `POST /ingest/host-metrics`, plus the remaining `cache_savings` view references, once every host sends the slim upload body. Keep durable gate-run and admission-wait facts. Live OS and host resource monitoring stays on `prometheus-node-exporter` + `grafana-alloy`.

Non-goals: changing the retained gate-run or admission-wait entries, dropping historical `host_metrics` or `cache_savings` tables, or touching `packages/cache`'s `/tasks/*` telemetry.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` feature audit): ✅ move OS host and local cache metrics to `prometheus-node-exporter` + `grafana-alloy` in host config, and ✅ replace the resident sender with one-shot `quest records flush` (CLI side shipped in [kixel-ai/quest#1824](https://github.com/kixel-ai/quest/pull/1824)). Amended 2026-12-24 (maintainer, `/quest-plan` CLI deletion diet): ✅ also contract `cacheSavings` off `POST /ingest/host-metrics` once [kixel-ai/quest#2508](https://github.com/kixel-ai/quest/pull/2508) stops sending it.

Amended 2026-12-28 (maintainer, `/quest-plan` parallelism audit): ✅ split out [expand-host-metrics-and-drop-dead-views.md](/quest/m1/slim-quest/expand-host-metrics-and-drop-dead-views.md) (unblocked immediately) and [switch-host-metrics-sender.md](/quest/m1/slim-quest/switch-host-metrics-sender.md) (after `server-deployed`) so this quest holds only the final server contraction once a release with slim senders rolls out, dropping the stale `Scheduled: 2027-01-11` date (`host_metrics` has had zero rows since `2026-12-12 04:00 UTC` and `cache_savings` since `2026-12-26 10:49 UTC`).

Implementation details:

- **Pre-flight check**: verify via `quest query` that `SELECT max(reported_at) FROM host_metrics` and `SELECT max(ingested_at) FROM cache_savings` remain empty since `2026-12-26 10:50:00` UTC and that active hosts have upgraded to the release containing [switch-host-metrics-sender.md](/quest/m1/slim-quest/switch-host-metrics-sender.md).
- **Contract `packages/core/src/host-metrics.ts` and `packages/server/src/endpoints/host-metrics.ts`:**
  - Delete the `spec`, `rollups`, `cacheScrapes`, and `cacheSavings` schemas, types (`HostSpec`, `CacheSavingsSummary`, `UnitSaving`), `WORKLOAD_GROUPS`, `SCRAPE_SOURCES`, `cacheRun`, `rollup`, `scrape`, and their `HOST_METRICS_LIMITS` entries from `packages/core/src/host-metrics.ts` (keeping `gateRuns` and `admitWaits` intact, and simplifying `freshHostMetrics`, `emptyHostMetrics`, and `logEntry`).
  - Delete `host_metrics` and `cache_savings` row mappers from `packages/server/src/endpoints/host-metrics.ts` so it writes only `host_gate_runs` and `host_admit_waits`.
  - Drop `Unsent` and `Unemitted` from `packages/server/test/wire/host-metrics.ts`.
- **Clean up remaining `cache_savings` readers, views, and docs:**
  - Remove `cache_savings` from `ui_host_coverage` and the `caches` CTE from `v_host_health` (`packages/server/migrations/views/hosts.sql`), and drop `cache_savings` from `overview.coverage` (`packages/server/dashboards/queries/overview.ts`).
  - Remove the `cache_savings`-backed views (`ui_host_cache_counts`, `v_cache_repeats`, `v_host_cache_estimates`, `ui_host_cache_estimates`, keeping `ui_task_cache` intact) from `packages/server/migrations/views/caches.sql` with a sequential idempotent `DROP VIEW IF EXISTS` migration, and drop their dead queries in `packages/server/dashboards/queries/caches.ts`.
  - Remove the `cache_savings` stream from `v_stream_freshness` (`packages/server/migrations/views/health.sql`) and `STREAMS` / the host cache hit-rate check in `packages/server/src/health.ts`.
  - Clean up `cache_savings`-backed `cacheTrend` queries in `packages/server/dashboards/pages/system-caches.ts` (and `packages/server/dashboards/ui/system-caches.js`, keeping `ratios` on `ui_task_cache`) and `packages/server/dashboards/pages/attention.ts` (repointing `cacheTrendDaily` to `task_cache_events` or `ui_task_cache` so the 30-day cache trend stays populated from live remote lookups).
  - Update `docs/telemetry/ingest.md` and affected server/e2e tests (`packages/server/test/{ui-operations,pages,health,ui}.test.ts`).
- **Verification**: `server-skew`, `just check`, and `just test` pass.

## Required

- [Switch CLI host-logs to slim host-metrics uploads](/quest/m1/slim-quest/switch-host-metrics-sender.md) - CLI senders must stop posting `spec`, `rollups`, `cacheScrapes`, and `cacheSavings` first

## Waiting

- kixel-ai/quest: a release tag containing `switch-host-metrics-sender.md` has shipped and active hosts have upgraded to it (verify `git show <latest-release-tag>:packages/server/test/wire/host-metrics.ts` marks `spec`, `rollups`, `cacheScrapes`, and `cacheSavings` `Unsent`, and confirm via `quest query` that `host_metrics` and `cache_savings` have zero arrivals since `2026-12-26 10:50:00` UTC and active hosts report a post-release `rules_version`)

## Related

- [Expand POST /ingest/host-metrics for slim uploads and drop dead views](/quest/m1/slim-quest/expand-host-metrics-and-drop-dead-views.md) - Step 1 server expansion and dead rollup/risk view cleanup
- [Retire server decisions, turns, empty polls, and GitHub quota endpoints](/quest/m1/slim-quest/retire-server-decisions-turns-and-quota.md) - companion server contraction touching `views/hosts.sql`
- [kixel-ai/dotfiles#876](https://github.com/kixel-ai/dotfiles/issues/876) - host `prometheus-node-exporter` + `grafana-alloy` provisioning
- [kixel-ai/dotfiles#878](https://github.com/kixel-ai/dotfiles/issues/878) - hourly OS timer running `quest records flush` on always-on hosts
