# [S] Fix review stall-reset, verdict, and sandbox bugs

## Goal

Fix the verified runtime bugs in `packages/cli/src/review/`: the double bug preventing review acceptances from ever resetting PR-level stall streaks (`record.ts` + `stall.ts`), `score === 0` with only `low` notes passing a review (`verdict.ts`), Codex Linux sandbox crashes on dangling symlinks inside `$CODEX_HOME`, Antigravity sandbox `tmpdir()`/`linuxReviewDirectory` filtering and resumed-turn `files.txt` loss, partial-clone missing intermediate objects (`worktree.ts`), and `openStore()` reading prior PR state without holding its lock (`state.ts`).

Non-goals: unifying local/forge stall detection and per-run sandbox directories (tracked in `/quest/m1/review-reducer-and-sandbox-proofs.md`), or changing the documented rule that deleted quests count for nothing toward review size (`docs/review/seats.md:98-100`).

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ fix all verified `packages/cli/src/review/` runtime bugs in a focused `[S]` PR while preserving `docs/review/seats.md:98-100` for deleted quests (rejected: reversing the deleted-quest sizing rule without maintainer sign-off, or bundling review fixes with GitHub client and fleet placement changes).

- **Fix acceptance stall-reset double bug (`packages/cli/src/review/record.ts:601`, `packages/cli/src/review/stall.ts:87-96`):**
  - Preserve explicit acceptance ordering when `commitReview` records an acceptance (instead of omitting `order` and emitting `ordered: false` which `attemptStall` drops on line 91), and stop deduplicating acceptance attempts away behind the failing round's identical seat turn IDs (`stall.ts:92-94`) so maintainer/orchestrator acceptances reset the stall streak in production.
- **Fix `score === 0` pass bug (`packages/cli/src/review/verdict.ts:82`, `types.ts:154`, `record.ts:62`):**
  - Refuse or mark unpassing a review returning `score === 0` even when its only findings are `low` severity (which `seats.ts:532` moves into `notes`, leaving `round.findings = []`).
- **Fix reviewer sandbox, snapshot, and state-lock bugs (`packages/cli/src/review/{harnesses/codex,harnesses/agy,worktree,state}.ts`):**
  - In `harnesses/codex.ts:192-196` (`linuxMasks`), guard `nativeRealpath(path)` against dangling symlinks (`ENOENT`) inside `$CODEX_HOME` instead of crashing Linux Codex reviews.
  - In `harnesses/agy.ts:53-56,111-118` (`agySettings`, `agyTurn`), avoid stripping `tmpdir()`/`linuxReviewDirectory` from `denied` (preserving per-call deny instead of turn-aborting refused asks) and write `files.txt` on resumed turns too (since turn 1's workspace directory is deleted in `runner.ts:238`).
  - In `worktree.ts:24-66` (`requireObjects`), fetch intermediate commit objects and all merge bases needed for `git log -p <base>..HEAD` inside treeless (`--filter=tree:0`) partial clones.
  - In `state.ts:154-174` (`openStore`), lock prior PR state `last` before calling `loadState(last, fresh)` when a new PR replaces an earlier PR on the same branch (`last !== local && last !== path`).
- **Proof & verification:**
  - Update `packages/cli/test/review-stall.test.ts` to test real `commitReview` acceptance wire payloads preceded by the failing round with identical seat turn IDs.
  - Add regression tests for `score === 0` with `low`-only notes, dangling symlinks in `$CODEX_HOME`, `agy` resumed-turn `files.txt` and `denied` preservation, partial-clone snapshots, and `openStore()` prior-PR locking.
  - Run `just gate`.
