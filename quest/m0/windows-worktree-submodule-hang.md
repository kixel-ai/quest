# [S] Fix Windows hang in worktree nested-submodule initialization

## Goal

Reproduce on native Windows and fix the root cause of the hang in `test/worktree.test.ts` ("worktrees > initializes nested submodules before returning a new checkout and preserves them on restore") and any underlying `Worktrees.create` submodule-update bug in `packages/cli/src/worktree.ts` so the test passes natively on Windows without raising timeouts or weakening assertions.

Non-goals: raising test timeouts, skipping the nested-submodule test on Windows, or weakening its initialization and restore assertions.

## Plan

`Worktrees.create` (`packages/cli/src/worktree.ts:661-681`) runs `git worktree add` synchronously before spawning `gitAsync(record.path, ["submodule", "update", "--init", "--recursive"])`, so the reported `fatal: not a git repository` error is likely `afterEach` (`test/worktree.test.ts:85-88`) deleting the temp directory after timeout rather than the initial trigger.

- Isolate on native Windows which of the four nested-submodule `worktrees.create` calls (`nested`, `agent-child`, `wf_04c8d372-2e7-1`, `owned`) hangs, capturing child stdout and stderr before teardown so the real stall or error is observed directly.
- Inspect `gitAsync` (`packages/cli/src/worktree.ts:83-85`), which omits `GIT_TERMINAL_PROMPT: "0"` and `stdio: ["ignore", "pipe", "pipe"]` unlike `git()` (`packages/cli/src/git.ts:39-42`), and check whether `execFile` or Git on Windows blocks on stdin, credential prompts, or submodule clone behavior.
- Cover the two other submodule cases that hit the 300 s wall on a Windows host in [kixel-ai/quest#1690](https://github.com/kixel-ai/quest/pull/1690)'s `just test`: "records remotely fetched module pins and tags outside the branch-prune namespace" and "keeps nested submodule files and commits, including branches whose HEAD is back at the pin".
- Fix the root cause in `packages/cli/src/worktree.ts` (and test fixture setup if the stall is test-only) without extending timeouts or weakening assertions.
- Verification: `bun test test/worktree.test.ts -t "nested submodules"`, `bun test test/worktree.test.ts`, and `just check` / `just test` pass cleanly on native Windows.

## Hosts

- windows - reproduce and verify the nested-submodule hang on native Windows

## Closes

- [#1671](https://github.com/kixel-ai/quest/issues/1671)
