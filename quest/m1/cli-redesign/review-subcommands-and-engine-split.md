# [L] Split quest review subcommands, fix exit codes, and decouple engine from recorder

## Goal

Split `quest review`'s overloaded flag modes into disjoint subcommands with typed JSON dispositions, explicit accept flags, and consistent exit codes, and decouple the pure review engine from GitHub attestation and two-phase state persistence so the mutable `reviewed.recorded` closure disappears.

Non-goals: changing review model ladders or sandbox isolation (described in [docs/review.md](/docs/review.md#claude-codes-sandbox)), or reintroducing removed checkpoint locks, `quest advise`, or `next revise`/`next decide` states.

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan`): ✅ split `quest review` into disjoint subcommands (`quest review [pr]`, `quest review accept`, `quest review range`, removing `--reviewers` in favor of `quest admit --probe`), exit `0` on attested rounds (`done`/`respond`), `3` on outage/refusal, and `1` on unrecorded/status-refused (`next stop`), emit a typed `disposition` field in `--json`, replace review env-var attestation with `quest review accept --user-asked`, and split `runReviewEngine()` from explicit two-phase persistence (`savePending` before GitHub calls, `markCommitted` after attestation) (rejected: exiting `4` on `respond`; keeping `QUEST_USER_ASKED=1` env var for review accept). Amended 2026-12-25 (maintainer, `/quest-plan` reliability and error-DX audit): ✅ include per-target review locking, top-level `SIGTERM` cleanup, per-seat completion checkpointing, `runner.ts` 403/`noResult` diagnostic fixes, and structured `recordError` in `quest review --json` here so they land cleanly alongside the engine/persistence split (rejected: duplicating review-engine and persistence edits in a separate conflicting quest).

Implementation:

- **Disjoint subcommands (`packages/cli/src/commands/review.ts`)**:
  - `quest review [pr]` (runs a branch or PR review; supports `--base`, `--branch`, `--responses`, `--new`, `--size`, `--harness`, `--model`, `--effort`, `--exclude-model`, `--json`).
  - `quest review accept [pr] --reason <text> --user-asked [--release-status <id>...] [--json]` — takes none of `--responses`, `--harness`, `--model`, `--effort`, or `--new`, eliminating the manual `given([...])` rejection matrix in `packages/cli/src/commands/review.ts`.
  - `quest review range --base <sha> --head <sha> --seat <harness/model/effort> [--json]` — offline single-reviewer audit with no branch/PR/accept flags.
  - Drop `quest review --reviewers` once readiness lives on `quest admit --probe` (or keep readiness in one shared helper consumed by `quest admit`).
- **Consistent exit codes & typed JSON (`packages/cli/src/commands/review.ts`, `packages/cli/src/review/report.ts`)**:
  - Emit a discriminated `disposition: "done" | "respond" | "unrecorded"` and an explicit `recordError: string | null` (alongside structured findings/decisions/record) in `quest review --json` instead of forcing callers to grep prose `"next done:"` / `"next stop:"` or read plain stderr when recording fails.
  - Return exit `0` when the round completed and attested (`done`, `respond`), exit `3` on refusal or reviewer/tiebreaker outage, exit `2` only for invalid CLI usage, and exit `1` when attestation/recording failed or was skipped (`next stop`, own-build unrecorded run, `status refused`).
- **Decouple engine from recorder & harden review concurrency (`packages/cli/src/review/review.ts`, `packages/cli/src/review/record.ts`, `packages/cli/src/review/state.ts`, `packages/cli/src/review/seats.ts`, `packages/cli/src/review/base.ts`, `packages/cli/src/review/runner.ts`)**:
  - Refactor `review()` into `runReviewEngine(options, readOnlyDeps)` returning an immutable `ReviewResult` value without mutating `.git/quest/review/*.json` directly or returning the mutable `reviewed.recorded` closure.
  - Keep crash-safe two-phase persistence explicitly at the boundary: `store.savePending(result)` writes finished rounds to `.git/quest/review/` **before** any GitHub call (preserving the invariant so an interrupted or killed process never loses a finished round); `commitReview(result, github, store)` then attests GitHub, enqueues telemetry, and calls `store.markCommitted(receipt)` to commit attested acceptance/posted markers afterward.
  - Checkpoint each seat's completed round to `.git/quest/review/<hash>.json` as it finishes, whichever seat completes first (preserving parallel execution in `seatTogether`), so an outage/limit on another seat does not discard a paid verdict.
  - Serialize concurrent reviews targeting the same branch/checkout with `acquire()`/`waiting()` around `.git/quest/review/<hash>.json`, `.last`, and shared `readable` / `CLAUDE_CODE_TMPDIR` directories — eliminating state clobber and mid-turn temp-dir deletion while keeping deterministic paths for Claude's prompt cache.
  - Wire top-level `interrupts()` in `commands/review.ts`, passing `signal` through `fetchBase`, `detachedReview`, `prepare`, and `runSeats`, and reap stale `refs/quest/base/<dead-pid>` / `refs/quest/fetch/<dead-pid>-*` refs and orphaned detached review worktrees on startup.
  - Fix `review/runner.ts` failure diagnostics: preserve sanitized HTTP 403 details instead of discarding the body and misclassifying proxy/gateway/entitlement 403s as content-policy `ProviderRefusal` (which halts ladder fallback), keep sanitized exit/signal diagnostics on `noResult`, and capture useful leading/trailing stderr context instead of only the last 5 lines.
- **Skills, docs & tests**: update `packages/cli/assets/AGENTS.md`, `packages/cli/assets/skills/{review,iterate,afk,back,run}.md`, and `docs/review.md`; update and extend `packages/cli/test/review*.test.ts` covering subcommand flag isolation, exit codes `0`/`1`/`2`/`3`, typed `--json` dispositions + `recordError`, `quest review accept --user-asked`, crash-safe two-phase persistence + per-seat checkpointing (both sequential and parallel seat-failure cases), concurrent review locking, `SIGTERM` detached-worktree/ref cleanup, and HTTP 403/`noResult` runner classification.

## Related

- [Extract quest admit and split wait, setup, and hook into clean subcommands](/quest/m1/cli-redesign/subcommand-cleanup-admit-wait-setup-hook.md) - hosts reviewer readiness under `quest admit --probe`
- [Drop the server's GET /ingest/review-decisions route](/quest/m1/cli-redesign/cli-pr-state-client.md) - what remains of moving `postedLevel` and the other operational reads to `packages/cli/src/telemetry/pr-state.ts`
- [Harden local locks, atomic state writes, and gate supervision](/quest/m0/reliability/local-locks-and-gate-hardening.md) - self-healing `acquire()`/`waiting()` locks used by review target locking
