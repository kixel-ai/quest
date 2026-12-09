# Record task digests and pass flags on cache-savings rows

## Goal

Each task row an opted-in host uploads to `cache_savings` carries the unit's input digest and, for a unit that ran, whether it passed, so `quest query` can sum the time hosts spend re-running a digest another host already passed.

Today that time can only be bounded: `cache_savings`, `task_cache_events`, `ui_task_cache`, and `host_gate_runs` carry no digest, and `ran` rows carry no pass or fail. The 2026-12-08 bound over all production data (~8 hours, 6 hosts) was 0 s of cross-host repeats: only a linux/x64 and a win32/x64 host ran task-cached work, which cannot share keys, and all linux `ran` time (3,088 s) was ~1.2% of gated time (~256,000 s).

Non-goals: digests on `task_cache_events`, `ui_task_cache`, or `host_gate_runs`; a Grafana panel; CPU on Windows `ran` rows (repeat time is read in wall seconds, which every `ran` row carries).

## Plan

Decided 2026-12-08 (maintainer, `/quest-run`, [kixel-ai/quest#1092](https://github.com/kixel-ai/quest/pull/1092#issuecomment-7541519094)): ✅ keep the remote task cache PR parked and record an input digest and a passed flag on cache-savings task rows, then re-measure (rejected: keep parked without a schema change; close it).

Shared design, settled here for every child:

- **Wire.** `UnitSaving` (`packages/core/src/core/host-metrics.ts`) gains two optional fields, as `cargoBaselines` is optional on its run:
  - `digest?: string | null` - the hex SHA-256 `quest test` keyed the unit by (the task cache's `DIGEST` pattern), or null for a unit it computed none for (`--no-cache`, `cache = false`, an uncacheable prerequisite, or `skipped-diff`).
  - `passed?: boolean | null` - a boolean exactly when `outcome` is `ran` (true for `passed`, false for `failed` or `cancelled`), and null for a hit or a skip. The parser refuses a present `passed` that breaks this.
- **Three deploy-ordered changes, not one.** `server-skew` refuses a PR whose sender posts a field its merge base's parser does not take, and hosts and the server deploy separately. So the server expands first with both fields under `Unsent`, its deployment is verified, and only then does `quest test` send them (rejected: one PR, which `server-skew` fails; a sender that probes the server and falls back at runtime).
- **No contract step.** The fields stay optional and an absent one stores `NULL`: local log lines and uploads written before the sender change must keep parsing, and requiring them later would cost another deploy-ordered change with no gain to the measurement.
- **A pass is for its digest.** A `ran` row whose inputs changed while it ran (the case `quest test` already refuses to cache) logs a null digest, so a row with a digest and `passed` true always names inputs that passed.
- **Privacy.** A digest is a SHA-256 over the unit's inputs, the same value the host already posts to `/tasks/lookup`; it travels only in `POST /ingest/host-metrics` from hosts with `hostMetrics` on.

## Related

- [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) - the parked remote cache whose worth this measures
