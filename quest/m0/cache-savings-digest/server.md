# [S] Accept task digests and pass flags in host-metrics ingest

## Goal

`POST /ingest/host-metrics` takes an optional `digest` and `passed` on each cache-savings unit, stores them on the unit's `cache_savings` row, and a `v_cache_repeats` view lists each run of a digest another host had already passed. Uploads without the fields keep ingesting, and no sender posts them yet.

## Plan

The wire shape and its rules are the [epic's](/quest/m0/cache-savings-digest/README.md).

- **Parser** (`packages/core/src/core/host-metrics.ts`): `unit` takes `digest` and `passed` when present, as `cacheRun` takes `cargoBaselines`, checks `digest` against the task cache's `DIGEST` pattern (export it from `task-cache.ts` rather than repeat it), and refuses a present `passed` that is not a boolean exactly when `outcome` is `ran`. Update the file's header comment, which says an upload carries names and counters only.
- **Wire fixture** (`packages/server/test/wire.ts`): list both fields under `Unsent` for `host-metrics`, so `server-skew` holds every sender to not posting them until the sender quest drops them from it.
- **Migration**, at the next free number (open [kixel-ai/quest#1665](https://github.com/kixel-ai/quest/pull/1665) adds `0026`): `ALTER TABLE cache_savings ADD COLUMN IF NOT EXISTS digest Nullable(String), ADD COLUMN IF NOT EXISTS passed Nullable(Bool)`. Additive, so the previous server keeps inserting and a rollback needs no schema change.
- **Rows** (`packages/server/src/host-metrics.ts`): each unit row writes `digest: unit.digest ?? null` and `passed: unit.passed ?? null`. Cargo-baseline, substituter, and scrape rows leave both `NULL`; a baseline is the sum of crate rows already written, not a run of its own.
- **`v_cache_repeats`**, in the same migration, with a `COMMENT`: one row per `cache = 'tasks'` row with `outcome = 'ran'` and a digest, for which a different `host` has a row with the same `repository`, `task`, `crate`, and `digest` that is a pass (`passed`, or a `hit-local` or `hit-remote`) with an earlier `at`. Columns: the repeat's `host`, `person`, `at`, `repository`, `os`, `arch`, `task`, `crate`, `tier`, `digest`, `passed`, `elapsed_seconds`, `cpu_ms`, and the earliest such pass's `first_host` and `first_at`. `at` is a run's start, so two hosts' overlapping runs count by start order; the comment says so. A repeat with `passed` false is a unit that failed or was cancelled on inputs that passed elsewhere.

Tests: the parser takes a unit with and without the fields and refuses a malformed digest, `passed` on a hit or skip, and a null `passed` on `ran`; an ingested upload's fields reach `cache_savings`, and one without them stores `NULL`; against ClickHouse, `v_cache_repeats` matches a reference model over generated rows (same host, other host earlier and later, hit as the earlier pass, failed earlier run, null digest, another repository with the same digest); `server-skew` passes against the merge base.

## Related

- [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) - reads `v_cache_repeats` to decide whether the remote cache is worth resuming
