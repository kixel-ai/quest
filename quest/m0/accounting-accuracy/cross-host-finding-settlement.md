# [M] Fix cross-host review finding settlement and v_finding_outcomes erasure

## Goal

Stop `ui_reviewer_pulls` from erasing uncarried superseded findings out of raised finding counts, and hydrate open findings from `POST /ingest/pr-state` in `quest review` when local `.git/quest/review/` state is absent so cross-host follow-up rounds explicitly settle earlier rounds' catches as `fixed`, `refuted`, or `carriedTo`.

Non-goals: identical-diff zero-token base-merge replays (owned by [cli-cross-host-review-replay.md](/quest/m0/token-efficiency/cli-cross-host-review-replay.md)) or changing the GitHub commit status attestation format.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after Dark Matter accounting audit): ✅ pair the ClickHouse SQL accounting fix with cross-host open-finding hydration from `POST /ingest/pr-state` in `quest review` so catches raised on Host A and fixed before Host B's re-review are recorded as `fixed` rather than erased (rejected: SQL-only accounting change leaving cross-host catches permanently unsettled; dropping implicit `review_order` supersession completely).

- **Stop erasing uncarried supersessions in `ui_reviewer_pulls` (`packages/server/migrations/views/reviews.sql`)**:
  - Keep `v_finding_outcomes` recording `carried_round` / `carried_finding`, and in `ui_reviewer_pulls` compute net `findings` by subtracting only **carried** supersessions (`carried_round IS NOT NULL`, i.e., duplicate copies carried into a later round) rather than all `superseded` rows.
  - Keep `superseded` (or split `carried` vs `dropped`/uncarried supersessions) observable without letting an uncarried supersession (from `--new`, a dropped outcome post, or an earlier-version cross-host run) silently zero out `findings` for the round that raised it.
- **Hydrate cross-host open findings in `quest review` (`packages/cli/src/review/review.ts`, `packages/cli/src/review/seats.ts`, `packages/cli/src/review/outcomes.ts`, `packages/cli/src/telemetry/pr-state.ts`, `packages/cli/src/commands/review.ts`)**:
  - When reviewing an open PR without `--new`, if local `.git/quest/review/` state is absent or older than the latest attempt returned by `POST /ingest/pr-state` (`PullProgress.attempts`), hydrate open findings (carrying their posted `FindingRef` copy `(repository, number, harness, session, round, finding)`, `severity`, `file`, `line`, `title`, and `body` / summary) into the run's `settles` list.
  - Ensure `pr-state` returns every field needed to construct `Copy` (`repository`, `number`, `harness`, `session`, `round`, `finding`, `severity`, `path`, `line`, `title`, `body`) for open findings on the PR's latest attempt (expanding `packages/protocol/src/pr-state.ts` and `packages/server/src/endpoints/pr-state.ts` compatibly if any field is absent, following expand-before-contract).
  - Prompt the follow-up round on Host B to settle those hydrated findings just like local prior-round findings, emitting explicit `fixed`, `refuted`, or `superseded` (`carriedTo`) `FindingOutcome` rows for Host A's posted copies.
  - Preserve existing security boundaries: never hydrate prior-round findings across unrelated PRs or on `--new`, and keep contributor PR security passes bound to the current head/body.
- **Verification**: add ClickHouse view tests confirming uncarried supersessions do not erase `findings` while carried chains still avoid double-counting, plus CLI review tests simulating Host A raising a finding and Host B (empty `.git/quest/review/`, hydrated via `pr-state`) settling it as `fixed`, `refuted`, or `carriedTo`; run `just check` and `just test`.

## Related

- [Replay identical-diff base merges across hosts in quest review](/quest/m0/token-efficiency/cli-cross-host-review-replay.md) - also reads `POST /ingest/pr-state` in `quest review`
- [Split quest review subcommands, fix exit codes, and decouple engine from recorder](/quest/m1/cli-redesign/review-subcommands-and-engine-split.md) - refactors `review.ts` and `record.ts`
- [Preserve Claude resume metadata in v_sessions and fix ClickHouse cost and review views](/quest/m0/accounting-accuracy/session-resume-and-view-dedup.md) - also edits `packages/server/migrations/views/reviews.sql`
