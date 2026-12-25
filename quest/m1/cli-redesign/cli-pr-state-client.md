# [XS] Drop the server's GET /ingest/review-decisions route

## Goal

Remove `GET /ingest/review-decisions` from `packages/server` once no installed `quest` still calls it.

## Plan

- Every CLI operational read now goes through `POST /ingest/pr-state` (`packages/cli/src/telemetry/pr-state.ts`), which no longer answers decisions.
- A `quest` from before https://github.com/kixel-ai/quest/pull/2496 (v0.39.32 and older) asks this route to recover decisions flagged from another clone. Without it, that `quest` records the PR's review as incomplete, so the route outlives those installs.
- Delete `reviewDecisions` and its branches in `packages/server/src/ingest.ts`, `recordedDecisions` and its two types in `packages/server/src/pr-state.ts`, `REVIEW_DECISIONS` and `REVIEW_DECISION_STATUSES` in `packages/protocol/src/ingest.ts`, and the two `review-decisions` tests in `tests/e2e/ingest.test.ts`.

## Waiting

- kixel-ai/quest: a release containing https://github.com/kixel-ai/quest/pull/2496, then every host and pinning repository upgraded to it (compare `rules_version` of recent rows in `v_review_runs`)

## Related

- [Split quest review subcommands, fix exit codes, and decouple engine from recorder](/quest/m1/cli-redesign/review-subcommands-and-engine-split.md) - reads `postedLevel`
