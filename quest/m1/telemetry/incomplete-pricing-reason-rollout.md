# [XS] Verify server accepts incomplete pricing reasons before CLI emits them

## Goal

Confirm the live visibility server is deployed with optional `incompleteReason` ingest and its ClickHouse migration from [incomplete-pricing-reason.md](/quest/m1/telemetry/incomplete-pricing-reason.md) before [incomplete-pricing-reason-cli.md](/quest/m1/telemetry/incomplete-pricing-reason-cli.md) emits it from `packages/cli`.

## Plan

Split 2026-12-12 to enforce `server-skew` expand-before-contract deploy order. Once live ingest and ClickHouse are verified, delete this quest so [incomplete-pricing-reason-cli.md](/quest/m1/telemetry/incomplete-pricing-reason-cli.md) unblocks.

## Waiting

- Host configuration: apply the ClickHouse migration and deploy `packages/server` built from a commit containing [incomplete-pricing-reason.md](/quest/m1/telemetry/incomplete-pricing-reason.md); verify via `quest query "DESCRIBE TABLE sessions"` that the new incomplete-reason column exists on `sessions`.

## Required

- [Expand server schema for token-max incomplete pricing reasons](/quest/m1/telemetry/incomplete-pricing-reason.md) - adds optional incomplete-reason ingest and ClickHouse column
