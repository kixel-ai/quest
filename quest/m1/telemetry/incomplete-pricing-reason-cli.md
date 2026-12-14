# [S] Emit token-max incomplete pricing reasons from CLI

## Goal

Parse the structured incomplete-pricing reason(s) from `token-max sessions` JSON in `packages/cli` and emit them on uploaded `SessionRecord`s, removing both fields from `Unsent` in `packages/server/test/wire.ts`.

Non-goals: changing server ingest or ClickHouse views or changing `token-max` itself.

## Plan

Decided 2026-12-12 (maintainer): ✅ emit `models[].unpricedCodes` and `catalogRevision` from `packages/cli` once [incomplete-pricing-reason-rollout.md](/quest/m1/telemetry/incomplete-pricing-reason-rollout.md) confirms live server support.

Implementation notes:

- Parse the upstream `models[].unpricedCodes` and `catalogRevision` field(s) in `packages/cli/src/sessions.ts` and carry them onto `SessionRecord` in `packages/cli/src/send.ts`.
- Remove both fields from `Unsent` in `packages/server/test/wire.ts` and verify `server-skew` passes.

Tests: unit and sender round-trip tests in `test/sessions.test.ts` and `test/send.test.ts` verifying every upstream `models[].unpricedCodes` and `catalogRevision` variant parses and uploads cleanly.

## Required

- [Verify server accepts incomplete pricing reasons before CLI emits them](/quest/m1/telemetry/incomplete-pricing-reason-rollout.md) - ensures the deployed server accepts the field before CLI emission (`server-skew`)
