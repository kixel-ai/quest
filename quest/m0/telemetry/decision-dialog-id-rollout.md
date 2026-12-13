# [XS] Verify server accepts decision dialogId before CLI emits it

## Goal

Confirm the live visibility server is deployed with optional `DecisionRecord.dialogId` ingest and its ClickHouse `decisions.dialog_id` migration from [decision-dialog-id-server.md](/quest/m0/telemetry/decision-dialog-id-server.md) before [decision-dialog-id-cli.md](/quest/m0/telemetry/decision-dialog-id-cli.md) emits `dialogId` from `packages/cli`.

## Plan

Split 2026-12-12 to enforce `server-skew` expand-before-contract deploy order. Once live ingest and ClickHouse are verified, delete this quest so [decision-dialog-id-cli.md](/quest/m0/telemetry/decision-dialog-id-cli.md) unblocks.

## Waiting

- Host configuration: apply the ClickHouse migration and deploy `packages/server` built from a commit containing [decision-dialog-id-server.md](/quest/m0/telemetry/decision-dialog-id-server.md); verify via `quest query "DESCRIBE TABLE decisions"` that `dialog_id` exists on `decisions`.

## Required

- [Expand server schema for decision dialogId and deduplicated dialog wait](/quest/m0/telemetry/decision-dialog-id-server.md) - adds optional `dialogId` ingest and `decisions.dialog_id` column
