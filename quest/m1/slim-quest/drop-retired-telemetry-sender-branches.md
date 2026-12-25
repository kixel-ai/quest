# [XS] Delete retired breaker and non-ingest branches from the telemetry sender

## Goal

Remove two unreachable legacy branches from the CLI telemetry sender (`packages/cli/src/telemetry/{send,records,sessions}.ts`) whose tests were already removed in [kixel-ai/quest#2534](https://github.com/kixel-ai/quest/pull/2534): `breakerVerdict` pass-through (plus the sender's `"breaking"` pin role, unused since `quest break` was removed on 2026-12-16) and the retired `if (!url.endsWith("/ingest"))` discard branch in `sendOnce` (`queue` now writes only `<url>/ingest`).

Non-goals: removing `breakerVerdict` or the `breaking` role from `packages/core/src/record.ts` or `packages/server/` (which still read historical records).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` remaining-issues sweep): ✅ delete the unreachable `breakerVerdict` pass-through, sender `"breaking"` pin role, and `!url.endsWith("/ingest")` discard branch from `packages/cli/src/telemetry/` while keeping historical readers in `packages/core/src/record.ts` and `packages/server/` intact (rejected: leaving dead sender code in place). (Originally folded into `telemetry-flush-timeouts-and-quarantine.md`, split out cleanly once [kixel-ai/quest#2585](https://github.com/kixel-ai/quest/pull/2585) landed that quest.)

Implementation:

- Delete `breakerVerdict` pass-through in `packages/cli/src/telemetry/send.ts:205` (`queue`), `packages/cli/src/telemetry/records.ts:164` (`buildRecords`), and `packages/cli/src/telemetry/sessions.ts:542-543` (pin type), and drop `"breaking"` from the sender's pin `role` union.
- Delete the retired `if (!url.endsWith("/ingest"))` discard branch in `sendOnce` (`packages/cli/src/telemetry/send.ts:569`).
- Leave `breakerVerdict` and `breaking` in `packages/core/src/record.ts` and `packages/server/` untouched.
- Verification: `just check` and `just test`.

## Closes

- [#2539](https://github.com/kixel-ai/quest/issues/2539)
