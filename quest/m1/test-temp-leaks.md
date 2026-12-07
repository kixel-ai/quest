# [S] Stop test fixtures from leaking temp directories on Windows and Unix

## Goal

Every test run confines its temporary fixture directories (`quest-test-*`, `quest-template-*`, `quest-xdg-*`, `quest-kixel-*`, `quest-forge-*`) under one per-run parent directory removed on exit/signal with Windows-safe `rmSync` retries and a dead-PID stale-sibling sweep at startup, fails loudly when a fixture cannot be removed, and eliminates the unconditional temp-dir leaks in `test/kixel-fakes.ts` and `test/forge.test.ts`.

Non-goals: relying on dotfiles' external Windows cleaner to delete leaked quest test directories.

## Plan

Verified across the test harness:

- `test/fixture.ts` creates `quest-test-*` and `quest-template-*` directly in `tmpdir()` and removes them in `afterEach`/`afterAll` with plain `rmSync(dir, { recursive: true, force: true })` (no retries, and `dirs.splice(0)` abandons remaining entries if one throws Windows `EBUSY`/`EPERM`/`EFAULT`). On Windows, aborted/timed-out runs and transient file locks left 2,395 `quest-test-*` dirs in `%TEMP%`, including linked worktrees with a broken submodule that broke dotfiles' hourly Windows cleaner ([kixel-ai/dotfiles#691](https://github.com/kixel-ai/dotfiles/pull/691)).
- `test/state.ts` creates `quest-xdg-*` directly in `tmpdir()` with plain `rmSync`.
- Unconditional leaks on every OS: `test/kixel-fakes.ts` calls `mkdtempSync(join(tmpdir(), "quest-kixel-"))` with no cleanup hook at all, and `test/forge.test.ts` stores only one module-level `config` path overwritten when a test calls `dependencies()` multiple times.

Implementation guidance:

- Give `scripts/test.ts` (and a fallback for direct `bun test` runs) one per-run parent directory under `tmpdir()` (named with its PID, swept on normal exit and signals, with a startup sweep that removes stale sibling run directories whose owning PID is no longer alive, matching `test/scopes.ts`).
- Route `test/fixture.ts`, `test/state.ts`, `test/kixel-fakes.ts`, and `test/forge.test.ts` through the run's parent directory and tracked cleanup list so no test fixture is orphaned on any OS.
- Use bounded retry on `rmSync` for transient Windows `EBUSY`/`EPERM`/`EFAULT` locks, attempt removal of every remaining tracked directory instead of bailing on the first error, and fail the test loudly if any fixture still cannot be removed.
- Tests: verify per-run parent cleanup, dead-PID stale-sibling sweep (without touching a live sibling), retry + loud failure on an unremovable fixture, and zero leaked `quest-kixel-*`/`quest-forge-*` directories after `test/forge.test.ts` and `test/kixel-fakes.ts` callers finish.

## Closes

- [#1513](https://github.com/kixel-ai/quest/issues/1513)
