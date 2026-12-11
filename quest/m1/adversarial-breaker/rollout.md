# [XS] Verify the server accepts breaking telemetry before the CLI sends it

## Goal

The deployed Kixel Quest visibility server accepts `"breaking"` session records and an optional `breakerVerdict` column, and the legacy Worker accepts the `"breaking"` role (or senders use direct ingest), before `quest break` starts sending them, so no host's telemetry upload is rejected.

## Waiting

- Host configuration: apply the ClickHouse migration and deploy the visibility server built from a commit containing the ingest change ([kixel-ai/quest#1733](https://github.com/kixel-ai/quest/pull/1733), migration `breaker_outcome`). Verify that `quest query` confirms the new `breaker_verdict` column exists and that ingest accepts a synthetic `"breaking"` test record (or dry-run check) with 2xx. Remove this quest once verified.
- Host configuration: before the CLI sends the `breaking` role, redeploy the legacy Worker (`packages/web`) from a commit containing [kixel-ai/quest#1733](https://github.com/kixel-ai/quest/pull/1733), or switch every sender to direct ingest. The CLI's `legacy()` strips `breakerVerdict` but still forwards `role: "breaking"`, which an older Worker refuses, rejecting the whole batch. Verify the Worker accepts a synthetic `"breaking"` record with 2xx.
