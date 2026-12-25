# [L] Split quest review subcommands, fix exit codes, and decouple engine from recorder

## Goal

Split `quest review`'s five overloaded flag modes into disjoint subcommands with typed JSON dispositions, explicit unlock/accept flags, and consistent exit codes, and decouple the pure review engine from GitHub attestation and two-phase state persistence so the mutable `reviewed.recorded` closure disappears.

Non-goals: changing review model ladders, removing tiebreaker/checkpoint/advise machinery, or sandbox isolation (described in [docs/review.md](/docs/review.md#claude-codes-sandbox); the rest handled in [review-precision-and-tiebreaker.md](/quest/m0/review-precision-and-tiebreaker.md) and [drop-review-courtroom-and-advise.md](/quest/m0/drop-review-courtroom-and-advise.md); omit `--unlock`, checkpoint locks, and `revise`/`decide` dispositions once `drop-review-courtroom-and-advise.md` lands in `m0`).

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan`): ✅ split `quest review` into disjoint subcommands (`quest review [pr]`, `quest review accept`, `quest review range`, removing `--reviewers` in favor of `quest admit --probe`), exit `0` on attested rounds (`done`/`respond`/`revise`), `3` on locked/outage/refusal (including `next decide`), and `1` on unrecorded/status-refused (`next stop`), emit a typed `disposition` field in `--json`, replace review env-var attestation with explicit `--unlock user|afk` and `quest review accept --user-asked`, and split `runReviewEngine()` from explicit two-phase persistence (`savePending` before GitHub calls, `markCommitted` after attestation) (rejected: exiting `4` on `respond`/`revise`; keeping `QUEST_USER_ASKED=1` / `QUEST_AFK_UNLOCK=1` env vars for review unlock and accept).

Implementation:

- **Disjoint subcommands (`packages/cli/src/commands/review.ts`)**:
  - `quest review [pr]` (runs a branch or PR review; supports `--base`, `--branch`, `--responses`, `--new`, `--size`, `--harness`, `--model`, `--effort`, `--exclude-model`, `--unlock user|afk`, `--json`).
  - `quest review accept [pr] --reason <text> --user-asked [--release-status <id>...] [--json]` — takes none of `--responses`, `--harness`, `--model`, `--effort`, or `--new`, eliminating the manual `given([...])` rejection matrix at `packages/cli/src/commands/review.ts:241-309`.
  - `quest review range --base <sha> --head <sha> --seat <harness/model/effort> [--json]` — offline single-reviewer audit with no branch/PR/accept flags.
  - Drop `quest review --reviewers` once readiness lives on `quest admit --probe` (or keep readiness in one shared helper consumed by `quest admit`).
- **Consistent exit codes & typed JSON (`packages/cli/src/commands/review.ts`, `packages/cli/src/review/report.ts`)**:
  - Emit a discriminated `disposition: "done" | "respond" | "revise" | "locked" | "unrecorded"` in `quest review --json` alongside structured findings/decisions/record instead of forcing callers to grep prose `"next done:"` / `"next stop:"`.
  - Return exit `0` when the round completed and attested (`done`, `respond`, `revise`), exit `3` when refused/locked/outaged (`locked` / `next decide`, locked checkpoint refusal currently miscoded as `ReviewInputError` exit `2` at `packages/cli/src/review/review.ts:289`, or reviewer/tiebreaker outage), exit `2` only for invalid CLI usage, and exit `1` when attestation/recording failed or was skipped (`next stop`, own-build unrecorded run, `status refused`).
- **Decouple engine from recorder (`packages/cli/src/review/review.ts`, `packages/cli/src/review/record.ts`, `packages/cli/src/review/state.ts`)**:
  - Refactor `review()` into `runReviewEngine(options, readOnlyDeps)` returning an immutable `ReviewResult` value without mutating `.git/quest/review/*.json` directly or returning the mutable `reviewed.recorded` closure (`packages/cli/src/review/review.ts:900-998`).
  - Keep crash-safe two-phase persistence explicitly at the boundary: `store.savePending(result)` writes the finished rounds and checkpoint lock to `.git/quest/review/` **before** any GitHub call (preserving the invariant at `packages/cli/src/review/review.ts:928,963` so an interrupted or killed process never loses a finished round or a `next decide` lock); `commitReview(result, github, store)` then attests GitHub, enqueues telemetry, and calls `store.markCommitted(receipt)` to commit attested acceptance/posted markers afterward.
- **Skills, docs & tests**: update `packages/cli/assets/AGENTS.md`, `packages/cli/assets/skills/{review,iterate,afk,back,run}.md`, and `docs/review.md`; update and extend `packages/cli/test/review*.test.ts` covering subcommand flag isolation, exit codes `0`/`1`/`2`/`3`, typed `--json` dispositions, `--unlock user|afk`, and crash-safe two-phase persistence (verifying rounds and checkpoint lock survive an aborted/interrupted attestation while acceptance markers wait for attestation).

## Related

- [Extract quest admit and split wait, setup, and hook into clean subcommands](/quest/m1/cli-redesign/subcommand-cleanup-admit-wait-setup-hook.md) - hosts reviewer readiness under `quest admit --probe`
- [Switch CLI operational reads to POST /ingest/pr-state and delete embedded SQL](/quest/m1/cli-redesign/cli-pr-state-client.md) - removes `progressSql` and `GET /ingest/review-decisions` special-casing from `review/`
- [Delete single-backend Forge indirection and unify repo and git helpers](/quest/m1/cli-redesign/drop-single-forge-abstraction.md) - removes duplicate `reviewRemote()` fork-walk in `review/record.ts`
- [Build zero-dep schema combinators in protocol and replace hand-rolled validators](/quest/m1/cli-redesign/protocol-schema-combinators.md) - replaces `parseState`, `verdict`, and `advise` schema duplication
