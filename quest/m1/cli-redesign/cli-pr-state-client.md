# [XS] Drop the server's GET /ingest/review-decisions route

## Goal

Remove `GET /ingest/review-decisions` from `packages/server` once no installed `quest` still calls it.

## Plan

Decided 2026-12-28 (maintainer, `/quest-plan` parallelism audit): ✅ split wire-baseline retirement into [retire-wire-baselines.md](/quest/m1/slim-quest/retire-wire-baselines.md) and unblock this deletion as soon as a release containing that wire-baseline cleanup ships, dropping the pinning-repository wait (all 8 active fleet hosts upgraded past [#2496](https://github.com/kixel-ai/quest/pull/2496) with zero pre-`#2496` `v_review_runs` since `2026-12-26 10:23 UTC` — 64+ hours — and the remaining older downstream `flake.lock` pins from Dec 15–16 already exclude `quest` from `devShells`, using it only for offline `checks.quest`; rejected: keeping this quest gated on unrelated downstream `flake.lock` pin bumps).

- Every CLI operational read now goes through `POST /ingest/pr-state` (`packages/cli/src/telemetry/pr-state.ts`), which no longer answers decisions.
- A `quest` from before [#2496](https://github.com/kixel-ai/quest/pull/2496) (`v0.39.32` and older) asked this route to recover decisions flagged from another clone.
- Delete `reviewDecisions` and its branches in `packages/server/src/ingest.ts`, `recordedDecisions` and its two types in `packages/server/src/endpoints/pr-state.ts`, `REVIEW_DECISIONS` and `REVIEW_DECISION_STATUSES` in `packages/protocol/src/ingest.ts`, and `tests/e2e/ingest/review-decisions.test.ts`, and remove its test cases and docs mentions in `packages/server/test/pr-state.test.ts`, `packages/server/test/github-token.test.ts`, and `docs/telemetry/ingest.md`.
- Verify `server-skew`, `just check`, and `just test`.

## Required

- [Retire stale wire-skew baselines](/quest/m1/slim-quest/retire-wire-baselines.md) - removes the `GET /ingest/review-decisions` probe from `packages/server/test/wire/http.ts`

## Waiting

- kixel-ai/quest: a release tag containing the wire-baseline cleanup from `retire-wire-baselines.md` (verify `git show <latest-release-tag>:packages/server/test/wire/http.ts` no longer probes `REVIEW_DECISIONS`, and confirm via `quest query` that `v_review_runs` still shows zero pre-`v0.39.33` runs since `2026-12-26 10:24 UTC`)
