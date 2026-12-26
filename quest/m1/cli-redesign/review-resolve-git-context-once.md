# [S] Resolve a review's checkout and remotes once

## Goal

A review resolves its checkout's top level, prefix, and remote configuration once and passes them down, cutting repeated git processes without changing any review decision or freshness check.

Non-goals: caching commit presence (`git cat-file -e`) or ancestry (`git merge-base --is-ancestor`) checks across a review round, or reusing any GitHub answer.

## Plan

Decided 2026-12-25 (maintainer, `/quest-import`): ✅ resolve the checkout's top level, prefix, and remote configuration once per review and pass them down, leaving out any commit-presence or ancestry cache (rejected: the full scope of [#2632](https://github.com/kixel-ai/quest/issues/2632), which adds shared state to review-trust checks for little gain; closing it as low value).

Line numbers are from `f4039cf35`; find the same functions wherever the required split leaves them.

- **One immutable context**: build a read-only value holding the top level, the prefix, the remote names, and each remote's configured and rewritten URLs. Pass it as an argument, never through a module-level cache.
  - Build it where a review starts: in `selectPull` (`packages/cli/src/review/record.ts:251`) for `--pr`, which hands it on with the selected PR, and otherwise in `review()` (`packages/cli/src/review/review.ts:126`), which passes it to `reviewHead` (`:160`).
  - Take it instead of a path in `parseBase` (`packages/cli/src/review/base.ts:16-17`) and its callers (`:92,118,193`), and in `selectPull`, `openPull`, and `reviewRemote` (`packages/cli/src/review/record.ts:251-252,271,288,332-333`), so none reruns `git rev-parse --show-toplevel` or `git remote`. The callbacks `review()` calls for posting, authors, and models take it too, since each reaches `openPull`.
  - Let `readRemote` (`packages/cli/src/pr/github.ts:35-50`) answer from it, so one `git config --get-regexp` covers every remote. Keep reading rewritten URLs only when the configuration rewrites any.
  - Give `resolveRepo` (`packages/cli/src/pr/claims.ts`) the prefix as an argument instead of having it run `git rev-parse --show-prefix`. A review resolves from the top level, where the prefix is empty; its other callers keep passing their own directory's.
- **Detached review worktree**: `--pr` reviews run in a temporary worktree whose top level differs from the calling checkout's, so resolve the context again there and pass that one to everything running in it.
- **Leave review-trust lookups uncached**: do not change `packages/cli/src/review/history.ts:30-42,60-67`. Every `openPull` still asks GitHub again, and heads, bases, and `git status` are still read when they are used.
- **Measure**: count git processes by subcommand over one review test file, before and after on the same base, and put both counts in the PR. At `f4039cf35`, `packages/cli/test/review-accept.test.ts` ran about 2,080, of which 263 were `--show-toplevel`, 242 `remote`, and 150 `config --get-regexp`. Count again before starting, since the required split moves the baseline; the counts are evidence, not a gate.
- **Verify**: the existing review tests pass with their expected decisions unchanged. Cover a `--pr` review started from a subdirectory, a base on a remote whose name contains a slash, and a remote whose URL is rewritten by `insteadOf`, adding only the cases no test has. Run `just check` and `just test`.

## Required

- [Split quest review subcommands, fix exit codes, and decouple engine from recorder](/quest/m1/cli-redesign/review-subcommands-and-engine-split.md) - restructures the same review entrypoints and functions

## Closes

- [#2632](https://github.com/kixel-ai/quest/issues/2632)
