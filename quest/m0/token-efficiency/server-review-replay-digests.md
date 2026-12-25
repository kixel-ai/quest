# [S] Persist review diff and rules digests in server and expose replay tokens in POST /ingest/pr-state

## Goal

Store the `rawDiff` and review-rules digests on verified review runs in `packages/protocol` and `packages/server` and return the latest passing writer-PR replay token from `POST /ingest/pr-state`, enabling zero-token cross-host identical-diff base-merge replays once deployed.

Non-goals: consuming the replay token in `quest review` (implemented in [cli-cross-host-review-replay.md](/quest/m0/token-efficiency/cli-cross-host-review-replay.md) after this server change deploys), or replaying contributor PRs (which always need a fresh security pass).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after 30-day telemetry showed `1,282` merge-queue drops / `~441` merge conflicts yet `carried_from` fired on only `184/17,533` review runs [1.05%] because identical-diff replay state is local-clone-only): ✅ extend `ReviewedRun`, ClickHouse `verified_review_runs`, and `POST /ingest/pr-state` with optional replay digests first so the server deploys ahead of CLI senders (rejected: skipping cross-host replay).

Implementation:

- **Shared protocol & core schemas (`packages/core/src/reviews.ts`, `packages/protocol/src/pr-state.ts`)**:
  - Add optional `diffDigest` (64-char hex SHA-256 of `rawDiff(mergeBase, head)`), `rulesDigest` (64-char hex SHA-256 of `[given.instructions, given.rules]`), and `askFirst` (`AskFirst[]`, matching `ASK_FIRST_GATES`) on `ReviewedRun` in `packages/core/src/reviews.ts`.
  - Add optional nullable `replay` on `PullProgress` in `packages/protocol/src/pr-state.ts`: `{ head, mergeBase, baseRef, level, diffDigest, rulesDigest, decisions, askFirst }`. Because `parsePrStateResponse` runs with `{ strict: false }`, older CLIs ignore the new field cleanly.
- **ClickHouse migration & ingest (`packages/server/migrations/0013_review_replay_digests.sql`, `packages/server/src/rows.ts`, `packages/server/src/ingest.ts`)**:
  - Add migration `0013_review_replay_digests.sql` adding `diff_digest Nullable(FixedString(64))`, `rules_digest Nullable(FixedString(64))`, and `ask_first Array(LowCardinality(String)) DEFAULT []` to `verified_review_runs`.
  - Persist these fields in `packages/server/src/rows.ts` when ingesting verified review runs (defaulting to `null` / `[]` for older CLIs that omit them).
- **Expose replay token in `POST /ingest/pr-state` (`packages/server/src/pr-state.ts`)**:
  - In `progressStates()`, select `head`, `base_ref`, `base_sha`, `diff_digest`, `rules_digest`, `decisions`, `ask_first`, and `author_access` from `verified_review_runs FINAL` and populate `PullProgress.replay` from the newest verified non-carried run with `outcome = 'passed'`, `author_access = 'write'`, non-null `diff_digest` and `rules_digest`, and zero open findings across its seats (`null` when none exists or when a newer run on the PR left findings open).
- **Tests & docs**: add schema, ingest, and `pr-state` tests in `packages/protocol/test/pr-state.test.ts`, `packages/server/test/pr-state.test.ts`, and `tests/e2e/ingest.test.ts` (verifying contributor PRs and open-finding runs never emit a replay token, and older uploads without digests still ingest cleanly); update `docs/telemetry.md`.

## Related

- [Replay identical-diff base merges across hosts in quest review](/quest/m0/token-efficiency/cli-cross-host-review-replay.md) - CLI sender and consumer that activates once this deploys
