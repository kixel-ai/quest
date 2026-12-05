# [S] Fix Windows EBUSY cleanup race and 300s timeouts in test/agent.test.ts

## Goal

`test/agent.test.ts` passes reliably on Windows with no `EBUSY` temporary-directory cleanup failures and no 300s test timeouts.

## Plan

- Fix the deterministic `afterEach` hook-order race: `test/agent.test.ts` imports `tempDir` from `test/fixture.ts` (registering `fixture.ts`'s `rmSync` hook first) before registering its own `afterEach` that awaits `Promise.all(turns.splice(0))`. Because Bun runs `afterEach` in registration order, `fixture.ts` removes temp directories while background `runTurn` child processes still hold file handles on Windows.
- Register turn draining and spawned-process cleanup via `fixture.ts`'s `onTestEnd` (which runs before `rmSync`) and audit every `spawn(...)` / `runTurn` path in `test/agent.test.ts` so every child process tree exits before directory removal.
- Reproduce and fix the root cause of the 300s Windows timeouts in `test/agent.test.ts` without masking via retries or longer timeouts.

Tests: repeated runs of `bun test test/agent.test.ts` on Windows pass without `EBUSY` errors or timeouts.

## Hosts

- windows - EBUSY file-handle locks and timeouts reproduce on Windows

## Closes

- [#1431](https://github.com/kixel-ai/quest/issues/1431)
