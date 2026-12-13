# [XS] Verify server accepts decision dialogId before CLI emits it

## Goal

Confirm the live visibility server is deployed with optional `DecisionRecord.dialogId` ingest and its ClickHouse `decisions.dialog_id` migration from [kixel-ai/quest#1956](https://github.com/kixel-ai/quest/pull/1956) before [decision-dialog-id-cli.md](/quest/m0/telemetry/decision-dialog-id-cli.md) emits `dialogId` from `packages/cli`.

## Plan

Split 2026-12-12 to enforce `server-skew` expand-before-contract deploy order. Once live ingest and ClickHouse are verified, delete this quest so [decision-dialog-id-cli.md](/quest/m0/telemetry/decision-dialog-id-cli.md) unblocks.

## Waiting

- Host configuration: apply the ClickHouse migration and deploy `packages/server` built from a commit containing [kixel-ai/quest#1956](https://github.com/kixel-ai/quest/pull/1956); verify via `quest query "DESCRIBE TABLE decisions"` that `dialog_id` exists on `decisions`.
