# [XS] Verify the server takes task digests before the CLI sends them

## Goal

The deployed visibility server accepts `digest`, `passed`, `lookedUpAt`, and `finishedAt` on cache-savings units before any `quest test` posts them, so no host's hourly upload is refused whole.

## Waiting

- Host configuration: apply the ClickHouse migration that adds `cache_savings.digest`, `passed`, `looked_up_at`, `finished_at`, and `v_cache_repeats`, and deploy the visibility server built from a commit containing [the ingest change](/quest/m0/cache-savings-digest/server.md). Verify that `POST /ingest/host-metrics` answers 2xx to an upload whose one `skipped-diff` unit carries all four fields as null, which exercises the parser and the columns without adding a digest the view could match, and that `quest query "SELECT count() FROM system.columns WHERE table = 'cache_savings' AND name IN ('digest', 'passed', 'looked_up_at', 'finished_at')"` returns 4 and `quest query "SELECT count() FROM v_cache_repeats"` answers. Remove this quest once those pass.

## Required

- [Accept task digests and pass flags in host-metrics ingest](/quest/m0/cache-savings-digest/server.md) - the parser, columns, and view to deploy
