# [S] Expand POST /ingest/host-metrics for slim uploads and drop dead host-rollup and risk views

## Goal

Expand `POST /ingest/host-metrics` to accept slim uploads omitting `spec`, `rollups`, `cacheScrapes`, and `cacheSavings` (so the CLI sender can drop them once deployed to `server-deployed`), and remove the already-empty `host_metrics` rollup views/dashboard panels plus the unused `v_host_current`, `v_host_history`, and `risk_tier`/`risk_reason` dashboard columns.

Non-goals: switching `packages/cli/src/telemetry/host-logs.ts` off the legacy fields or marking them `Unsent` in `packages/server/test/wire/host-metrics.ts` (owned by [switch-host-metrics-sender.md](/quest/m1/slim-quest/switch-host-metrics-sender.md) once this expansion deploys), deleting the optional server-side parsers or `cache_savings` views (owned by [slim-host-metrics-and-sender.md](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) after release rollout), touching GitHub quota views/panels (owned by [retire-server-decisions-turns-and-quota.md](/quest/m1/slim-quest/retire-server-decisions-turns-and-quota.md)), or dropping historical `host_metrics` / `review_runs` table columns.

## Plan

Decided 2026-12-28 (maintainer, `/quest-plan` parallelism audit splitting [slim-host-metrics-and-sender.md](/quest/m1/slim-quest/slim-host-metrics-and-sender.md)): ✅ split the host-metrics wire contraction into three `server-skew`-safe `[S]` steps (server expand + dead rollup/risk views -> CLI sender switch -> server parser contraction) and unblock Step 1 immediately (rejected: deferring dead rollup/risk view drops to Step 3; keeping the entire sequence frozen on `Scheduled: 2027-01-11`).

Verified on 2026-12-28:

- Live ClickHouse showed `max(reported_at) FROM host_metrics` at `2026-12-12 04:00:48 UTC` (17 days of zero rows, past the 7-day threshold) and `max(ingested_at) FROM cache_savings` at `2026-12-26 10:49:29 UTC` (63+ hours of zero rows after `#2508` rolled out).
- `v_host_current`, `v_host_history`, `ui_culprits.risk_tier`, `ui_pr_benchmark.risk_tier`, and `ui_pr_benchmark.risk_reason` have zero external readers in `kixel-ai/quest` or `kixel-ai/dotfiles` (decided 2026-12-21, maintainer: drop them without a separate quest of their own; keep both `ui_culprits` and `ui_pr_benchmark` reports, regrouping `ui_culprits` by `model`, and keep past tiers readable in `review_runs`). Note that `packages/web/src/workflow.ts` mentioned in earlier notes was already retired in [#2239](https://github.com/kixel-ai/quest/pull/2239).
- Under `packages/server/scripts/baselines.ts`, `server-deployed` still requires `spec`, `rollups`, `cacheScrapes`, and `cacheSavings`, so expanding the server first is mandatory before the CLI can switch.

Implementation details:

- **Expand `POST /ingest/host-metrics` (`packages/core/src/host-metrics.ts`, `packages/server/src/endpoints/host-metrics.ts`):**
  - Make `spec`, `rollups`, `cacheScrapes`, and `cacheSavings` optional (`s.optional(...)`) on `uploadFields`. In `freshHostMetrics`, **leave absent optional fields (`rollups`, `cacheSavings`, `cacheScrapes`) absent** (filter each only when defined — never default them to `[]`, so Step 2's slim sender does not re-add retired empty arrays inside `drainQueue`), while `emptyHostMetrics` and `hostMetrics()` treat omitted arrays as empty (`?? []`).
  - In `upload`'s refinement, check `spec.host === host` only when `spec !== undefined`, and fail loud if any of `rollups`, `cacheSavings`, or `cacheScrapes` is non-empty when `spec === undefined` (legacy `host_metrics` and `cache_savings` rows require `spec` fields).
  - In `packages/server/src/endpoints/host-metrics.ts`, guard `spec.logicalCores > 65535` and `platform = { os: spec.os, arch: spec.arch }` on `spec !== undefined` so slim uploads without `spec` emit `host_gate_runs` and `host_admit_waits` normally and empty arrays for `host_metrics` and `cache_savings`.
  - Keep `packages/server/test/wire/host-metrics.ts` sending `spec`, `rollups`, `cacheScrapes`, and `cacheSavings` in this PR so `newSender` passes `server-skew` against `server-deployed`. Add unit/e2e tests verifying the server accepts slim payloads omitting all four optional fields and refuses non-empty legacy arrays without `spec`.
- **Drop dead `host_metrics` rollup views/queries and dead host/risk views & columns:**
  - In `packages/server/migrations/views/hosts.sql` (and a sequential idempotent `DROP VIEW IF EXISTS` migration in `packages/server/migrations/`, matching `0010_drop_junit_results.sql` and `0012_drop_model_throughput.sql`):
    - Drop `ui_host_workloads`, `ui_host_saturation`, `v_host_current`, and `v_host_history`.
    - Simplify `v_host_health` to drop the `host_metrics` CTE/join and rollup-only columns (`cores`, `memory_bytes`, `os`, `arch`, `cpu_model`, `physical_cores`, `battery`, `samples`, `cpu_ms`, `cpu_capacity_ms`, `memory_avg_bytes`, `cpu_utilization`, `memory_utilization`, `memory_peak_utilization`, `memory_available_bytes`, `swap_peak_bytes`, `oom_kills`, `load_per_core`, `psi_*`, `disk_*`, `quest_tasks_bytes`, `nix_store_bytes`, `overlay_*`, `physical_*`, `active_agents`, `active_gates`, `queued_gates`), keeping `v_host_gate_hours` (gate runs, queue/run ms, admit waits), `caches` (`cache_savings`, removed in Step 3), and `quota`/`requests` (removed by [retire-server-decisions-turns-and-quota.md](/quest/m1/slim-quest/retire-server-decisions-turns-and-quota.md)).
    - Update `ui_host_overview` to drop `cpu_pct` and `memory_pct` while retaining `gate_queue_ms_per_run` and `admit_ms_per_wait`.
  - In `packages/server/dashboards/queries/hosts.ts`, `packages/server/dashboards/pages/system-fleet.ts`, `packages/server/dashboards/ui/system-fleet.js`, and `packages/server/dashboards/ui/state.js`:
    - Remove the dead `hosts`, `saturation`, and `workloads` queries from `queries/hosts.ts`, remove the empty `work` query from `pages/system-fleet.ts`, and remove `D.work`, `hostCards()`, and hardware charts from `ui/system-fleet.js` and `ui/state.js` (keeping `D.quota` intact for [retire-server-decisions-turns-and-quota.md](/quest/m1/slim-quest/retire-server-decisions-turns-and-quota.md), plus `hostQueueWaits`, `hostCommands`, `hostWaits`, heartbeats, and the host drawer's heartbeat/session/review summary).
  - In `packages/server/migrations/views/breakages.sql`, `packages/server/migrations/views/pulls.sql`, `packages/server/dashboards/queries/quality.ts`, `packages/server/dashboards/queries/pull.ts`, and `docs/telemetry/query.md`:
    - Drop `risk_tier` from `ui_culprits` (regrouping by `days, repository, model`) and drop `risk_tier` and `risk_reason` from `v_pr_benchmark` / `ui_pr_benchmark` (keeping `review_outcome` and every other column intact, keeping `review_runs` table columns readable, and removing "and risk" from `v_pr_benchmark`'s description in `docs/telemetry/query.md`).
  - Update affected tests (`packages/server/test/{coverage,ui,ui-operations,health,fixture,compaction}.test.ts` and `tests/e2e/schema-migrate.test.ts` as needed).
- **Verification**: run `server-skew`, `just check`, and `just test`.

## Related

- [Switch CLI host-logs to slim host-metrics uploads](/quest/m1/slim-quest/switch-host-metrics-sender.md) - follows once this server expansion deploys to `server-deployed`
- [Contract the host-metrics wire to gate runs and admission waits](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - removes retired wire parsers and `cache_savings` view refs after release rollout
- [Retire server decisions, turns, empty polls, and GitHub quota endpoints](/quest/m1/slim-quest/retire-server-decisions-turns-and-quota.md) - companion retirement also touching `views/hosts.sql` and `dashboards/pages/system-fleet.ts`
