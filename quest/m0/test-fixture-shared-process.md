# [S] Fix test/fixture.ts and test/land-shared.ts hooks across shared bun test processes

## Goal

Make `test/fixture.ts` and `test/land-shared.ts` teardown hooks run for every test file sharing a `bun test` process, fix `template()` cache invalidation across files, and clean up leaked test globals so non-parallel multi-file `bun test` runs (such as `bun test test/agent.test.ts test/zz.test.ts`) pass cleanly.

Non-goals: adding a brittle preload snapshot-diff leak detector (closed in [kixel-ai/quest#1551](https://github.com/kixel-ai/quest/issues/1551)) or requiring `--parallel` to mask shared-process state bugs.

## Plan

Verified on `main` (`1f9bd9fbd3`, still broken after PR #1544):

- `test/fixture.ts:65-68, 83-85` registers module-level `afterEach` (`closers`/`dirs`) and `afterAll` (`templates`), which in `bun:test` attach only to the first test file that evaluates the module in a shared process. When `test/agent.test.ts` runs second in the same process, its `onTestEnd` cleanup (`test/agent.test.ts:54-75`: `SIGTERM`, awaiting `turns`, `unstubAllEnvs()`, `vi.restoreAllMocks()`) never executes, leaking `FAKE_MODE` and an emptied `PATH` (line 912) across ~18 tests.
- `test/fixture.ts:82-105` (`template()`) also breaks across files: File A's `afterAll` deletes `templates`, while the closure variable `built` still points to the deleted path so `cpSync(built, dir)` throws `ENOENT` in File B.
- `test/land-shared.ts:23-32` has the same module-level `beforeEach`/`afterEach` binding bug and overwrites `process.env.PATH` directly without restoring it.
- `test/review.test.ts:494` calls `onGitHub(s.repo, [])` (`stubGlobal("fetch", ...)`) without restoring globals in teardown.

Implementation notes:

- Move `test/fixture.ts`'s `afterEach` (`closers`/`dirs`) and `afterAll` (`templates`) registration into `test/preload.ts` (or a preloaded registry imported by `test/fixture.ts`) so `bun:test` attaches teardown globally to every test in the process regardless of import order, and clear `built` (or check existence / defer deletion to preload `afterAll`) in `template()`.
- Fix `test/land-shared.ts:23-32` to avoid module-level `beforeEach`/`afterEach` that only bind to the first importing file and to scope/restore `PATH` via `stubEnv` / `onTestEnd`.
- Restore `globalThis.fetch` after `test/review.test.ts:494`.
- Add a two-file non-parallel regression test (run in both file orders, reproducing `test/agent.test.ts` paired with another `test/fixture.ts` consumer) verifying Git lookup, env/stub isolation, and temp-dir cleanup.

## Closes

- [#1546](https://github.com/kixel-ai/quest/issues/1546)
