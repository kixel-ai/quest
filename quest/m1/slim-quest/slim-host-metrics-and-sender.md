# [M] Contract the host-metrics wire to gate runs and cache savings once every sender has upgraded

## Goal

Retire unused hardware `spec`, `rollups` and `cacheScrapes` from `POST /ingest/host-metrics` once all senders have upgraded. Keep durable gate-run, wait and cache facts. A separate [opt-in metrics publisher](/quest/m1/live-hosts/README.md) supplies live resource observations over MoQ.

Non-goals: changing the retained gate-run, admission-wait, or cache-savings entries, or `packages/cache`'s `/tasks/*` telemetry.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` feature audit): ✅ move OS host and local cache metrics to `prometheus-node-exporter` + `grafana-alloy` in host config, and ✅ replace the resident sender with one-shot `quest records flush`. The CLI side shipped in [kixel-ai/quest#1824](https://github.com/kixel-ai/quest/pull/1824); the `server-skew` check (expand before contract) kept the wire whole there, since a server refusing `spec`, `rollups`, or `cacheScrapes` would refuse every older sender's upload.

- ✅ Contract the old periodic POST independently of the optional MoQ publisher. Keep `quest records flush` for individual facts. Remove the dashboard’s legacy hourly queries before dropping their views. Keep the separate private host snapshot history.
- Expand first: let the server take an upload without `spec`, `rollups`, and `cacheScrapes`, carrying the `os` and `arch` its `cache_savings` rows need at the top level, and list the dropped fields under `Unsent` in `packages/server/test/wire.ts`.
- Then switch `packages/cli/src/telemetry/host-logs.ts` to the slim body, and once every sender posts it, delete the spec, rollup, and scrape parsers, `WORKLOAD_GROUPS`, `HostRollup`, and the server's `host_metrics` rows, views, and dashboard queries that read them (`packages/server/migrations/`, `packages/server/dashboards/queries.ts`).
- Read what the slim senders no longer send as unknown, not zero (decided 2026-12-11 on [kixel-ai/quest#1824](https://github.com/kixel-ai/quest/pull/1824)): session records carry `shell: null`, yet `packages/web/src/workflow.ts`'s workflow query turns a null `$.shell` into no conflict merges, unlike its guarded `pushed`, so give `merges` the same null guard (`ui_shell_exits`/`v_shell_cpu` are already dropped by migration `0045`, and repointing `ui_ingestion_health`/`ui_host_coverage` from `host_metrics` to `host_gate_runs` and `cache_savings` landed in [kixel-ai/quest#1969](https://github.com/kixel-ai/quest/pull/1969)).
- Also drop what no code reads (decided 2026-12-21, maintainer, `/quest-plan`; rejected: a quest of its own; a pause on dashboard work): the `v_host_current` and `v_host_history` views, `ui_writer_pulls`'s `plan_advice` and `advice_size`, and the `risk_tier` and `risk_reason` columns of `ui_culprits` and `ui_pr_benchmark`. Keep both reports: regroup `ui_culprits` by model and select the other columns as now. Past tiers stay readable in `review_runs`, as the [insight epic](/quest/m1/insight/README.md) promises. Recheck for readers first, in `kixel-ai/dotfiles` too. Keep the snapshot history tables and `breaking` ingestion, which past data needs.
- Check before contracting: `quest query "SELECT max(reported_at) FROM host_metrics"` shows no rollup reported in the past week.
- Verification: `just check`, `just test`, and `server-skew` pass.

## Scheduled

- 2027-01-11 - leaves a month for hosts to upgrade to a `quest` that posts no rollups

## Related

- [kixel-ai/dotfiles#876](https://github.com/kixel-ai/dotfiles/issues/876) - host `prometheus-node-exporter` + `grafana-alloy` provisioning
- [kixel-ai/dotfiles#878](https://github.com/kixel-ai/dotfiles/issues/878) - hourly OS timer running `quest records flush` on always-on hosts
- [Remove deprecated quest records install self-teardown shim](/quest/m1/slim-quest/drop-records-install-shim.md) - removes the transition teardown `quest records install` once hosts upgrade
