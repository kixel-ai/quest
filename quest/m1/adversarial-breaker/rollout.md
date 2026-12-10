# [XS] Verify the server accepts breaking telemetry before the CLI sends it

## Goal

The deployed Kixel Quest visibility server accepts `"breaking"` session records and optional `breakerVerdict` / `breakerSummary` columns before `quest break` starts sending them, so no host's telemetry upload is rejected.

## Waiting

- Host configuration: apply the ClickHouse migration and deploy the visibility server built from a commit containing the ingest change ([kixel-ai/quest#1733](https://github.com/kixel-ai/quest/pull/1733), migration `breaker_outcome`). Verify that `quest query` confirms the new `breaker_verdict` and `breaker_summary` columns exist and that ingest accepts a synthetic `"breaking"` test record (or dry-run check) with 2xx. Remove this quest once verified.
