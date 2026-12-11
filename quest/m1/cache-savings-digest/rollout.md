# [XS] Verify the server takes task digests before the CLI sends them

## Goal

The deployed visibility server accepts `digest`, `passed`, `lookedUpAt`, and `finishedAt` on cache-savings units before any `quest test` posts them, so no host's hourly upload is refused whole.

## Waiting

- Host configuration: apply the ClickHouse migration that adds `cache_savings.digest`, `passed`, `looked_up_at`, `finished_at`, and `v_cache_repeats` (plus `0015_host_metrics.sql`'s `cargoBaselines` acceptance in `cache_savings`, carried over from retired `host-metrics/server-views.md`), and deploy the visibility server built from a commit containing [the ingest change](https://github.com/kixel-ai/quest/pull/1727) (migration `0027_cache_repeats`). Verify that `POST /ingest/host-metrics` answers 2xx to an upload whose one `skipped-diff` unit carries all four fields as null and accepts `cargoBaselines`, which exercises the parser and the columns without adding a digest the view could match, and that `quest query "SELECT count() FROM system.columns WHERE table = 'cache_savings' AND name IN ('digest', 'passed', 'looked_up_at', 'finished_at')"` returns 4 and `quest query "SELECT count() FROM v_cache_repeats"` answers. Remove this quest once those pass.
