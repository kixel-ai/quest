# Record task digests and pass flags on cache-savings rows

## Goal

Each task row an opted-in host uploads to `cache_savings` carries the unit's input digest and, for a unit that ran, whether it passed, so `quest query` can sum the time hosts spend re-running a digest another host already passed.

Today that time can only be bounded: `cache_savings`, `task_cache_events`, `ui_task_cache`, and `host_gate_runs` carry no digest, and `ran` rows carry no pass or fail. The 2026-12-08 bound over all production data (~8 hours, 6 hosts) was 0 s of cross-host repeats: only a linux/x64 and a win32/x64 host ran task-cached work, which cannot share keys, and all linux `ran` time (3,088 s) was ~1.2% of gated time (~256,000 s).

Non-goals: digests on `task_cache_events`, `ui_task_cache`, or `host_gate_runs`; a Grafana panel; CPU on Windows `ran` rows (repeat time is read in wall seconds, which every `ran` row carries).

## Plan

Decided 2026-12-08 (maintainer, `/quest-run`, [kixel-ai/quest#1092](https://github.com/kixel-ai/quest/pull/1092#issuecomment-7541519094)): ✅ keep the remote task cache PR parked and record an input digest and a passed flag on cache-savings task rows, then re-measure (rejected: keep parked without a schema change; close it).

Amended 2026-12-10 (maintainer, `/quest-plan` CI velocity overhaul): ✅ superseded the hold on [kixel-ai/quest#1092](https://github.com/kixel-ai/quest/pull/1092); remote task caching now unblocks and lands immediately without waiting on `v_cache_repeats` (the 2026-12-08 0 s sample covered ~8 hours with only one Linux host running task-cached work and predated same-host loopback and tailnet agent + CI runner sharing). This epic continues independently to measure cross-host and cross-runner cache repeat savings in production once deployed.

Shared design, settled here for every child:

- **Wire.** `UnitSaving` (`packages/core/src/core/host-metrics.ts`) gains four optional fields, as `cargoBaselines` is optional on its run:
  - `digest?: string | null` - the hex SHA-256 (the task cache's `DIGEST` pattern) of a unit the cache could serve: the key a hit was read by, or the key a `ran` unit's pass is or would be cached under. Null otherwise: a `skipped-diff`, a run without the cache (`--no-cache`), a `cache = false` task (which `quest test` digests but never caches), or a unit with no digest (an uncacheable prerequisite).
  - `passed?: boolean | null` - a boolean exactly when `outcome` is `ran` (true for `passed`, false for `failed` or `cancelled`), and null for a hit or a skip. The parser refuses a present `passed` that breaks this.
  - `lookedUpAt?: string | null` - when `quest test` looked the unit's digest up in the cache, hit or miss, and null for a unit it looked nothing up for. It looks every unit up before scheduling any, so this, not the later spawn, is when a shared cache would have had to hold the pass.
  - `finishedAt?: string | null` - when a `ran` unit's batch ended, which is the earliest its pass could serve anyone, and null for a hit or a skip. A run's `at` is the start of the whole `quest test`, which cannot order two hosts' overlapping runs. The parser refuses a `lookedUpAt` before the run's `at`, a `finishedAt` before its `lookedUpAt`, and a `finishedAt` on a unit that did not run.
- **Three deploy-ordered changes, not one.** `server-skew` refuses a PR whose sender posts a field its merge base's parser does not take, and hosts and the server deploy separately. So the server expands first with the fields under `Unsent`, its deployment is verified, and only then does `quest test` send them (rejected: one PR, which `server-skew` fails; a sender that probes the server and falls back at runtime).
- **No contract step.** The fields stay optional and an absent one stores `NULL`: `Unsent` needs them optional while the server leads, and requiring them afterwards would cost another deploy-ordered change with no gain to the measurement.
- **A pass is for its digest.** A passing `ran` unit keeps its digest only when `quest test` would cache the pass: its reports are valid and its inputs did not change while it ran. So a row with a digest and `passed` true always names a pass another host could have reused.
- **Privacy.** This sends task digests off the machine alongside `/tasks/lookup` once [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) lands. A digest is a SHA-256 over the unit's inputs, the caller's keyed variables among them by value, in the format `/tasks/lookup` takes; it travels only in `POST /ingest/host-metrics` from hosts with `hostMetrics` on.

## Related

- [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) - the remote cache whose cross-host repeat savings this measures (unparked 2026-12-10; no longer blocked here)
