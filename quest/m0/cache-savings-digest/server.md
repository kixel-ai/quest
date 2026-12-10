# [S] Accept task digests and pass flags in host-metrics ingest

## Goal

`POST /ingest/host-metrics` takes an optional `digest`, `passed`, `lookedUpAt`, and `finishedAt` on each cache-savings unit, stores them on the unit's `cache_savings` row, and a `v_cache_repeats` view lists each run of a digest another host had already passed. Uploads without the fields keep ingesting, and no sender posts them yet.

## Plan

The wire shape and its rules are the [epic's](/quest/m0/cache-savings-digest/README.md).

- **Parser** (`packages/core/src/core/host-metrics.ts`): `unit` takes each of the four fields when present, as `cacheRun` takes `cargoBaselines`, checks `digest` against the task cache's `DIGEST` pattern (export it from `task-cache.ts` rather than repeat it), refuses a present `passed` that is not a boolean exactly when `outcome` is `ran`, and reads `lookedUpAt` and `finishedAt` as it reads other instants, under the epic's ordering and null rules. Update the file's header comment, which says an upload carries names and counters only.
- **Wire fixture** (`packages/server/test/wire.ts`): list the four fields under `Unsent` for `host-metrics`, so `server-skew` holds every sender to not posting them until the sender quest drops them from it.
- **Migration**, at the next free number (open [kixel-ai/quest#1665](https://github.com/kixel-ai/quest/pull/1665) adds `0026`): `ALTER TABLE cache_savings ADD COLUMN IF NOT EXISTS digest Nullable(String), ADD COLUMN IF NOT EXISTS passed Nullable(Bool), ADD COLUMN IF NOT EXISTS looked_up_at Nullable(DateTime64(3, 'UTC')), ADD COLUMN IF NOT EXISTS finished_at Nullable(DateTime64(3, 'UTC'))`. Additive, so the previous server keeps inserting and a rollback needs no schema change.
- **Rows** (`packages/server/src/host-metrics.ts`): each unit row writes `digest: unit.digest ?? null`, `passed: unit.passed ?? null`, `looked_up_at: unit.lookedUpAt ?? null`, and `finished_at: unit.finishedAt ?? null`. Cargo-baseline, substituter, and scrape rows leave them `NULL`; a baseline is the sum of crate rows already written, not a run of its own.
- **`v_cache_repeats`**, in the same migration, with a `COMMENT`: one row per repeat, a `cache = 'tasks'` row with `outcome = 'ran'`, a digest, and a `looked_up_at`, for which a different `host` holds a pass of the same `repository`, `task`, `crate`, and `digest` that was available no later than the repeat's `looked_up_at`. A pass is a row with `passed` true, available at its `finished_at`, or a `hit-local` or `hit-remote`, available at its `looked_up_at`. Columns: the repeat's `host`, `person`, `at`, `repository`, `os`, `arch`, `task`, `crate`, `tier`, `digest`, `passed`, `elapsed_seconds`, `cpu_ms`, and the earliest such pass's `first_host` and `first_available_at`. Rows with a `NULL` repository match nothing, since a digest is only comparable within one repository, and the comment says so. A repeat with `passed` false is a unit that failed or was cancelled on inputs that passed elsewhere.

Tests: the parser takes a unit with and without the fields and refuses a malformed digest, `passed` on a hit or skip, a null `passed` on `ran`, a `lookedUpAt` before the run's `at`, a `finishedAt` before its `lookedUpAt`, and a `finishedAt` on a hit; an ingested upload's fields reach `cache_savings`, and one without them stores `NULL`; against ClickHouse, `v_cache_repeats` matches a reference model over generated rows (same host, another host's pass finishing before and after the repeat's lookup, one finishing between the repeat's lookup and its spawn, two hosts' overlapping cold runs, a hit as the earlier pass, a failed earlier run, a null digest, a null repository, another repository with the same digest); `server-skew` passes against the merge base.

## Related

- [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) - reads `v_cache_repeats` to decide whether the remote cache is worth resuming
