# [XS] Fix supervised-release turn test on Windows

## Goal

Wrap Windows `.cmd` batch shims via `programCommand` in `managed()`'s `hostScopes.run` mock in `test/agent.test.ts` so `test/agent.test.ts` › `"claude and agy turns in a registered quest worktree use supervised release, keeping .tmp and session hooks"` passes natively on Windows without skipping any assertions.

Non-goals: changing production Windows supervision behavior (`agent.ts` remains unsupervised on Windows) or skipping the test on `win32`.

## Plan

`test/agent.test.ts` declares the supervised-release turn test with `test(...)` (the only `managed()` test not gated by `posix(...)`). On Windows, `fake()` creates `claude.cmd` and `agy.cmd` batch shims, `managed()` mocks `hostScopes.check()` to succeed so `agent.ts` enters the supervised path, and `managed()`'s `hostScopes.run` mock calls `spawn(command[0], command.slice(1), ...)` directly without `programCommand` (`cmd.exe` wrapping), throwing `EINVAL` so `quest agent start` exits 1 at `expect(claude.code).toBe(0)`.

- Update `managed()`'s `hostScopes.run` mock in `test/agent.test.ts` to call `programCommand(command[0], command.slice(1), options.env)` (already imported in `test/agent.test.ts`) and spawn its `{ file, args, windowsVerbatimArguments }` (matching `packages/cli/src/agent.ts:971-976` so Node does not re-quote `/c "..."`), keeping all existing assertions intact (refusing concurrent release, preserving `.tmp`, honoring Claude hooks, and retaining a live attached session for `agy`).
- Verification: run `bun test test/agent.test.ts -t "supervised release"` and full `just check` / `just test` on native Windows (and confirm no regression on Unix).

## Hosts

- windows - reproduce and verify the native Windows batch-shim failure

## Closes

- [#1656](https://github.com/kixel-ai/quest/issues/1656)
