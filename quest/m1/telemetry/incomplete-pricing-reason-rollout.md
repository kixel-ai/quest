# [XS] Verify server accepts incomplete pricing reasons before CLI emits them

## Goal

Confirm the live visibility server is deployed with optional `models[].unpricedCodes` and `catalogRevision` ingest and migration 0056 before [incomplete-pricing-reason-cli.md](/quest/m1/telemetry/incomplete-pricing-reason-cli.md) emits it from `packages/cli`.

## Plan

Split 2026-12-12 to enforce `server-skew` expand-before-contract deploy order. Once live ingest and ClickHouse are verified, delete this quest so [incomplete-pricing-reason-cli.md](/quest/m1/telemetry/incomplete-pricing-reason-cli.md) unblocks.

## Waiting

- Host configuration: apply the ClickHouse migration and deploy `packages/server` with migration 0056. Verify via `quest query "DESCRIBE TABLE sessions"` that `unpriced_codes` and `catalog_revision` exist on `sessions`.
