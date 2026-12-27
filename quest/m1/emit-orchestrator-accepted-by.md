# [XS] Emit acceptedBy = "orchestrator" on accepted review uploads

## Goal

Emit `reviewed.acceptedBy ?? "maintainer"` on accepted review uploads in `packages/cli/src/review/record.ts`, remove `"runs.acceptedBy=orchestrator"` from `Unemitted` in `packages/server/test/wire/reviews.ts`, and add a unit test covering `quest review accept --orchestrator` uploads once `kixel.quest` is deployed at `>= 2daa4585c`.

Non-goals: changing server schema, ingest validation (`packages/server/src/endpoints/reviews.ts:44,89`), or wire fallback behavior for older senders.

## Plan

- Replace the hardcoded `acceptedBy: "maintainer" as const` at `packages/cli/src/review/record.ts:660` and `packages/cli/src/review/record.ts:675` with `acceptedBy: reviewed.acceptedBy ?? "maintainer"`.
- Remove `"runs.acceptedBy=orchestrator"` from `Unemitted` in `packages/server/test/wire/reviews.ts:9-16` and add `orchestrator: null` to `"runs.acceptedBy"` in `payloads` (`packages/server/test/wire/reviews.ts:185`) so `tests.server-skew` exercises the wire payload end-to-end.
- Add a unit test in `packages/cli/test/review-accept.test.ts` asserting that `quest review accept --orchestrator` uploads `acceptedBy: "orchestrator"` on both normal and carried accepted runs.
- Verification: `just check` (including `server-skew`) and `just test` pass.

## Waiting

- kixel-ai/quest: `kixel.quest` server deployed with [#2803](https://github.com/kixel-ai/quest/pull/2803) (`2daa4585c`) and past rollback safety so `POST /ingest/reviews` accepts `acceptedBy: "orchestrator"` without HTTP 400

## Closes

- [#2802](https://github.com/kixel-ai/quest/issues/2802)
