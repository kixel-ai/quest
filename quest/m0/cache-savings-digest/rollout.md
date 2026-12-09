# [XS] Verify the server takes task digests before the CLI sends them

## Goal

The deployed visibility server accepts `digest` and `passed` on cache-savings units before any `quest test` posts them, so no host's hourly upload is refused whole.

## Waiting

- Host configuration: apply the ClickHouse migration that adds `cache_savings.digest`, `cache_savings.passed`, and `v_cache_repeats`, and deploy the visibility server built from a commit containing [the ingest change](/quest/m0/cache-savings-digest/server.md). Verify that `POST /ingest/host-metrics` answers 2xx to an upload whose unit carries `digest` and `passed`, and that `quest query "SELECT digest, passed FROM cache_savings FINAL WHERE digest IS NOT NULL LIMIT 1"` returns that row. Remove this quest once both pass.

## Required

- [Accept task digests and pass flags in host-metrics ingest](/quest/m0/cache-savings-digest/server.md) - the parser, columns, and view to deploy
