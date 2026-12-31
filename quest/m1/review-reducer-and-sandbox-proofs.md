# [S] Add stateful RoundRecord + stall model checks and unify reviewer sandbox confinement

## Goal

Unify Quest's split-brain review stall detection (`reducer.ts` vs `stall.ts` vs `review.ts`) into one canonical stall reducer, centralize per-run reviewer temporary directories and `.owner` cleanup across Claude, Codex, and Antigravity, fix remaining review ref/env leaks, and prove the review reducer, sizing floor, and state-lock invariants with `fast-check` stateful model checks.

Non-goals: dead-code deletion of superseded pre-`#2996`/`#2994` helpers (tracked in `/quest/m1/slim-quest/prune-review-and-land-after-refactors.md`), or changing model ladders (`packages/cli/src/review/models.ts`).

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ replace the dual local/forge stall logic with one canonical reducer, unify per-run sandbox temp roots + reaping across all three harnesses, and add stateful `fc.commands` proofs for `RoundRecord` + `size.ts` + `openStore()` (rejected: keeping separate local/forge stall heuristics and scattered `/tmp`/`$TMPDIR` harness temp directories).

- **Unify stall detection (`packages/cli/src/review/{reducer,stall,review,record}.ts`):**
  - Replace the two incompatible stall calculators (`reducedStall` over local `failedAt`/`carriedAt` and `attemptStall` over inferred acceptance rows) with one canonical stall reducer over explicit attempt kinds (`"review" | "accept" | "replay"`), deriving both local and forge stall answers from the same function.
- **Unify per-run sandbox confinement & cleanup (`packages/cli/src/review/{harness,worktree,base,claude-sandbox,models}.ts`, `harnesses/{claude,codex,agy}.ts`):**
  - Centralize one per-run private directory tree (outside `HOME`, `$TMPDIR`, and world-writable `/tmp` where possible, replacing predictable `/tmp/quest-claude-<digest>` in `claude.ts:216`) covered by a single `.owner` lifecycle so `reapAbandoned()` (`worktree.ts:116-135`) cleans up snapshots, `diff-*` dirs, and killed `agy`/`codex`/`claude` workspaces uniformly.
  - Prune `refs/quest/reviewed/<sha>` and `refs/quest/pr/<number>` written by `fetchPull()` (`base.ts:149-150`) **only** once the PR is closed or merged and no saved local review state still references that SHA (keeping amended heads pinned for open PRs' incremental diffs per `base.ts:157`).
  - Pass `deps.env` through `ladders()` (`models.ts:104-116`) instead of caching globally against `process.env` keyed only by `models.json` path.
- **Add stateful model checks & property tests (`packages/cli/test/`):**
  - Extend `reducer.test.ts` with a general `fc.commands` stateful transition model over the full `RoundRecord` alphabet (`round`, `stamp[replay=false|true]`, `reset`, `externalSettled`, `accept`, `posted`, `legacy`, seat failovers, `--harness` alone runs, spared seats) + `commitReview` -> stall-reducer round-trip, checking open/fixed/refuted tally conservation, monotone floor, `localOpens` bijection, serialization idempotency, and acceptance stall reset after every step.
  - Add a `fast-check` property test for `size.ts` proving no PR that adds or modifies a quest of size `S` (or claims a `quest/*` branch of size `S`) can be reviewed below `S` via `--size`, while preserving `docs/review/seats.md:98-100` (deleted quests and permanent READMEs count for nothing).
  - Add a lock-coverage test for `openStore()` (`state.ts`) verifying every file path read or written is held under its `.lock`, plus regression tests for partial-clone (`--filter=tree:0`) multi-commit snapshots, dangling symlinks in `$CODEX_HOME`, and dedicated `packages/github/test/` unit/property tests for `packages/github/src/review-trust.ts` (`bindingFault` on slash branches, mixed-case SHAs, unreadable-permission status precedence, `contributorClearance`).
- **Verification:** `just gate` passes.

## Required

- [Fix review stall-reset, verdict, and sandbox bugs](/quest/m0/fix-review-stall-and-sandbox-bugs.md) - fixes live stall/verdict/sandbox/lock bugs before unifying the stall reducer and sandbox root

## Related

- [Prune superseded review and land layers after the active refactor wave](/quest/m1/slim-quest/prune-review-and-land-after-refactors.md) - complementary deletion pass
