# [XS] Drop the legacy tests field from the CI post parser

## Goal

Stop accepting the ignored `tests` field in `POST /ingest/ci` bodies (`parseCi`) once every downstream CI workflow has upgraded past [kixel-ai/quest#2458](https://github.com/kixel-ai/quest/pull/2458).

Non-goals: changing any retained `POST /ingest/ci` fields (`run`, `benchmarks`, `stages`) or the `quest ci post` sender (which already stopped sending `tests` in `#2458`).

## Plan

Decided 2026-12-25 (Advisor, on [kixel-ai/quest#2461](https://github.com/kixel-ai/quest/pull/2461)): ✅ Split [kixel-ai/quest#2383](https://github.com/kixel-ai/quest/issues/2383) step 2 into standalone `[XS]` quest `quest/m1/drop-ci-tests-field.md` scheduled `2027-01-25` (rejected: keeping folded into `slim-host-metrics-and-sender.md` on `2027-01-11`, dropping step 2).

- Pre-flight check before contracting: verify every downstream repository listed in `AGENTS.md` has updated `.github/workflows/` pins for `platform.yml@<sha>` and any workflow invoking `quest ci post` to a release at or past [kixel-ai/quest#2458](https://github.com/kixel-ai/quest/pull/2458).
- In `packages/protocol/src/ci.ts`, remove `"tests"` from the allowed keys in `parseCi` and drop the doc-comment note about ignoring `tests` from older senders (`CiUpload` already dropped `tests` in `#2458`).
- In `packages/core/test/ingest-wire.test.ts`, replace the `parseCi` assertions that `tests` is ignored with an assertion that `parseCi` rejects `tests` as an unknown field.
- Confirm `Unsent` in `packages/server/test/wire.ts` (already updated in `#2458`) and `server-skew` require no further wire fixture changes.
- Verification: `just check`, `just test`, and `server-skew` pass.

## Scheduled

- 2027-01-25 - leaves about a month after [kixel-ai/quest#2458](https://github.com/kixel-ai/quest/pull/2458) for downstream workflow pins to roll forward

## Closes

- [#2383](https://github.com/kixel-ai/quest/issues/2383)
