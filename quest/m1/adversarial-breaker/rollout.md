# [XS] Verify the server accepts breaking telemetry before the CLI sends it

## Goal

The deployed Kixel Quest visibility server accepts `"breaking"` session records and optional `breakerVerdict` / `breakerSummary` columns before `quest break` starts sending them, so no host's telemetry upload is rejected.

## Waiting

- Host configuration: apply the ClickHouse migration and deploy the visibility server built from a commit containing [the ingest change](/quest/m1/adversarial-breaker/server.md). Verify that `quest query` confirms the new `breaker_verdict` and `breaker_summary` columns exist and that ingest accepts a synthetic `"breaking"` test record (or dry-run check) with 2xx. Remove this quest once verified.

## Required

- [Accept breaking role and breaker outcome fields in telemetry ingest](/quest/m1/adversarial-breaker/server.md) - the parser and ClickHouse migration to deploy
