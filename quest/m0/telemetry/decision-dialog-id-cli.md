# [S] Emit dialogId on asked decisions from CLI

## Goal

Populate `DecisionRecord.dialogId` in `packages/cli` from each question dialog's harness call identifier (Claude `AskUserQuestion` `tool_use_id` and Codex `request_user_input` / `request_user_input_async` `call_id`) so batched questions share one dialog identity in ClickHouse and `ui_pr_lifecycle` stops multiplying elapsed answer time by batch size.

Non-goals: changing server ingest or ClickHouse views (owned by [kixel-ai/quest#1956](https://github.com/kixel-ai/quest/pull/1956)) or modifying question UX.

## Plan

Decided 2026-12-12 (maintainer): ✅ emit `dialogId` on asked `DecisionRecord`s after the server expand deploys, keeping per-question rows and removing `dialogId` from `Unsent` in `packages/server/test/wire.ts`.

Implementation notes:

- Extend `Answer` in `packages/cli/src/messages.ts` (or `transcript-parse.ts` if [delete-usage-and-messages.md](/quest/m1/slim-quest/delete-usage-and-messages.md) has landed) to carry both `dialogId` (`tool_use_id` for Claude `AskUserQuestion`, `call_id` for Codex `request_user_input` / `request_user_input_async`, `null` only when a legacy transcript lacks one) and `askedAt` directly via the call matching already present in `packages/cli/src/transcript.ts:113-119,166-192`, eliminating the redundant transcript scan and timestamp lookup in `packages/cli/src/decisions.ts:44-49`.
- Keep `askedAt` strictly local on `Answer` to compute `load.answerMs` in `sessionDecisions()` (`packages/cli/src/decisions.ts`), and emit only `dialogId` as the new wire field on asked `DecisionRecord`s (`null` for unasked `local-choice` entries).
- Take `medianAnswerMs` in `packages/cli/src/decisions.ts` once per `dialogId` rather than per question, so a batched dialog's shared wait counts once there too (found in [kixel-ai/quest#1956](https://github.com/kixel-ai/quest/pull/1956)).
- Remove `dialogId` from `Unsent` in `packages/server/test/wire.ts` and verify `server-skew` passes.

Tests: unit and sender round-trip tests in `test/messages.test.ts` and `test/decisions.test.ts` verifying multi-question Claude and Codex batches emit distinct `ordinal`s sharing the exact same `dialogId`, while separate sequential dialogs emit distinct `dialogId`s.

## Required

- [Verify server accepts decision dialogId before CLI emits it](/quest/m0/telemetry/decision-dialog-id-rollout.md) - ensures the deployed server accepts `dialogId` before CLI emission (`server-skew`)
