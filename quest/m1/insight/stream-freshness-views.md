# [S] Split freshness and coverage views per ClickHouse-owned stream

## Goal

Report freshness and coverage separately for each ClickHouse-owned stream in `ui_ingestion_health`, `ui_host_coverage`, and `/api/health`—covering `queue_snapshots` (with separate observation and arrival times), `ci_stages`, `ci_runs` resource coverage, `host_gate_runs`, and `cache_savings`, while retiring dead `host_metrics` immediately—so fresh-empty polls, quiet event-driven repositories, never-seen streams, stale sources, and backfills stay distinguishable without changing the exporter checks. The separate MoQ subscriber owns freshness for its host snapshots.

Non-goals: tracking Prometheus-owned host OS (`node_exporter`, `cAdvisor`) or cache-server (`Harmonia`, `mbx-cache`) scrapes in ClickHouse (owned by `kixel-ai/dotfiles#965` and its target-down alerts), polling hosts from the server to infer CI stage upload success (preserving `/quest/m0/queue-visibility/ci-job-telemetry.md`'s trusted post boundary), or contracting the `POST /ingest/host-metrics` wire before `/quest/m1/slim-quest/slim-host-metrics-and-sender.md`.

## Plan

Decided 2026-12-12 (maintainer, `/quest-import` of `#1916`): ✅ narrow freshness views strictly to ClickHouse-owned streams (`queue_snapshots`, `ci_stages`, `ci_runs`, `host_gate_runs`, `cache_savings`), pulling forward the `host_metrics` -> `host_gate_runs` + `cache_savings` cutover from `slim-host-metrics-and-sender.md` now that `#1824` stopped emitting `host_metrics` rollups, and leaving host OS / cache-server freshness to `kixel-ai/dotfiles#965` (rejected: waiting until `2027-01-11` and `ci-job-telemetry.md`).

Implementation (`packages/server/migrations/`, `packages/server/src/health.ts`, `packages/server/dashboards/`, `packages/server/test/`):
1. **Separate observation time from arrival time:**
   - Add an `ingested_at` column via a forward migration to `queue_snapshots` (and confirm `ci_stages`, `ci_runs`, `host_gate_runs`, and `cache_savings` retain distinct source observation and server ingest timestamps) so replayed or backfilled rows never revive live freshness.
2. **Per-stream reporting contracts (`ui_ingestion_health`, `ui_host_coverage`, `/api/health`):**
   - Add `queue_snapshots` and `ci_stages` to `ui_ingestion_health`, separate queue snapshot membership from queue transitions and CI stage/resource metrics from job results, and repoint host freshness from dead `host_metrics` to `host_gate_runs` and `cache_savings` with per-source staleness windows in `packages/server/src/health.ts` matching flush-on-stop/hourly hosts rather than one global timeout.
   - Distinguish `fresh (empty)` (a recent periodic queue snapshot with zero entries), `quiet` (an event-driven repository with no recent transitions), `never-seen` (fix `/api/health` so empty `queue_snapshots` never reports `queue.ok = true`), `stale`, and `disabled`/unsupported.
3. **Dashboard & verification (`packages/server/dashboards/`, `packages/server/test/`):**
   - Show observation time, last successful arrival, expected coverage and a reason for missing data in Sources. Link actionable gaps from Overview to their affected panels. Distinguish partial coverage from fresh zeroes, especially for CI resources and empty queues. Keep unaffected data readable on a single-source failure.
   - Test a fresh-empty periodic poll, a quiet event-driven repo, a never-seen stream, a stale source, an explicitly disabled source, and a delayed/backfilled upload that must not clear staleness. Verify `just check`, `just test`, and `server-skew` pass.

## Closes

- [#1916](https://github.com/kixel-ai/quest/issues/1916)

## Related

- [Measure and post CI/merge-queue job resources, Nix rebuild signals, and stage timings](/quest/m0/queue-visibility/ci-job-telemetry.md) - emits `queue_snapshots` and `ci_stages`
- [Contract the host-metrics wire to gate runs and cache savings once every sender has upgraded](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - wire/table contraction scheduled for `2027-01-11`
- [Live host metrics](/quest/m1/live-hosts/README.md) - keep the separate MoQ observation age distinct from sender heartbeats and exporter health
