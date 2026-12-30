# [S] Run reviews in isolated remote-free snapshots and retire embeddedGitCredential

## Goal

Replace linked `detachedReview` worktrees with remote-free `isolatedSnapshot` checkouts (`git init` + `objects/info/alternates` pointing only to `<parent-common>/objects`) across `quest review` (local-branch and PR runs), `quest triage`, and `quest review range` (`audit.ts`), close the outside-`$HOME` Claude sandbox `confinementDeniedRead` gap, and retire `embeddedGitCredential` once live cross-platform `just review-sandbox` passes ([the review reducer spike](/docs/spikes/review-reducer-and-state.md) Slice 3).

Non-goals: modifying review scoring/verdict rules, retiring `LOGIN_PATHS`, or skipping live sandbox verification on macOS/Linux/Windows.

## Plan

Decided 2026-12-29 (autonomous `/quest-plan` after 24h PR audit of [#2902](https://github.com/kixel-ai/quest/pull/2902)): ✅ adopt `#2902` Slice 3 (`isolatedSnapshot` confinement) because making parent `.git/config`, `FETCH_HEAD`, git remotes, hooks, and credentials structurally absent from the reviewer's Git common dir (in ~76 ms with zero object copies) — and fixing the live outside-`$HOME` Claude deny-list gap — compounds confinement security permanently across `review`, `triage`, and `audit` (rejected: pruning Slice 3 based on LOC delta alone and keeping regex-based `embeddedGitCredential` scanning over linked worktrees).

Implementation details:

1. **Remote-free `isolatedSnapshot` (`packages/cli/src/review/worktree.ts`, `review.ts`, `triage.ts`, `audit.ts`):**
   - Replace `detachedReview` with `isolatedSnapshot` (`git init --object-format=<fmt>` from `git rev-parse --show-object-format`, writing only `<parent-common>/objects` into `.git/objects/info/alternates`, copying `<parent-common>/shallow` when present so `git merge-base` preserves shallow boundaries, `git update-ref --no-deref HEAD <head>`, and `git --attr-source=<emptyTree> reset --hard <head>`).
   - Handle `--filter=blob:none` partial/promisor clones cleanly (matching `packages/cli/src/review/review.ts:122-135` and `docs/review.md:29`): because the remote-free snapshot has no promisor remote and cannot lazily fetch missing blobs during `git reset --hard`, detect promisor remotes (`git config --type=bool --get-regexp '^remote\..*\.promisor$'`) and pre-fetch missing objects for `<head>` and `<merge-base>` in the parent checkout before creating the snapshot (or refuse a promisor clone with an actionable `ReviewRefusal` if objects cannot be materialized), with dedicated partial-clone test coverage.
   - Wrap **every** review caller in `isolatedSnapshot`: `packages/cli/src/review/review.ts:211-212` (both `selected` PR runs and local-branch reviews), `packages/cli/src/review/triage.ts:154`, and `packages/cli/src/review/audit.ts:81`.
   - Keep crash cleanup: a snapshot is no registered worktree, so record each one's owner (as `reapAbandoned` reads from worktree locks today) in a file beside it, and have `reapAbandoned` scan those files and remove snapshots whose owner is dead.
   - Keep the caller's original `GitContext` for forge lookups (`openPull`, `parseBase`, `## Models`, `author`) and `deps.queue` (`cwd: checkout`); pass `snap` only to reviewer processes and sandbox roots.
2. **Close outside-`$HOME` deny-list gap & retire `embeddedGitCredential` (`packages/cli/src/review/claude-sandbox.ts`, `seats.ts`, `triage.ts`):**
   - Explicitly add the caller's real `checkout` and `<parent-common>` to `confinementDeniedRead` (`packages/cli/src/review/claude-sandbox.ts:188, 306`), reopening only `<parent-common>/objects` in `allowRead`, so parent clones outside `$HOME` (e.g. `/srv/work/repo/.git/config`) cannot be read by deny-list-based Claude sandboxes. Preserve `LOGIN_PATHS` intact.
   - Verify `just review-sandbox` live across Linux and macOS (Claude, Codex, Antigravity `agy`) and Windows (Codex MXC), adding a sandbox test case with a parent clone outside `$HOME` carrying an `http.extraHeader` credential.
   - Once all live sandbox checks pass, delete `embeddedGitCredential` (`claude-sandbox.ts:216-259`, callers in `seats.ts:148` and `triage.ts:150`).

Tests: unit tests for `isolatedSnapshot` (object format, shallow boundary, zero remotes/config, empty-tree attributes, outside-`$HOME` `denyRead` entries, a killed review's snapshot reaped by the next run) plus live `just review-sandbox` verification on Linux, macOS, and Windows; verify `just check` and `just test`.

## Related

- [Replace mutable review state with append-only RoundRecord reducer](/quest/m1/cli-redesign/review-round-reducer.md) - companion `#2902` Slice 2 state-machine refactor
- [Stateless RoundRecord reducer and structured PR state spike](/docs/spikes/review-reducer-and-state.md) - Slice 3 confinement benchmarks and mandatory conditions
