# [M] Run the own-queue tests on Windows

## Goal

Port `test/land-shared.ts`'s fake-forge URL routing and `questOnPath` shim (plus POSIX-only `PATH` and hook assumptions in `test/land-queue-*.test.ts`) so the pure own-queue suites run natively on Windows with Linux as a control, while keeping Linux-only POSIX fixer-spawning cases skipped on `win32`.

Non-goals: changing the lost-push retry or own-queue production policy, increasing product timeouts, or porting the Linux-only land fixer container/FIFO wrappers (`test/land-fixer.test.ts`, `test/land-watch.test.ts` FIFO tests, and fixer-spawning cases) to Windows.

## Plan

Decided 2026-12-08 (maintainer, `/quest-import` of [kixel-ai/quest#1647](https://github.com/kixel-ai/quest/issues/1647)): ✅ unskip and port the pure own-queue suites on native Windows while keeping the few fixer-spawning cases that rely on Linux-only POSIX `mkfifo`/`#!/bin/sh` fixer wrappers skipped on `win32` (rejected: keeping all own-queue tests Linux-only; porting Linux-only fixer wrappers).

- Port `test/land-shared.ts`:
  - Fix `questOnPath()` to use `path.delimiter` (`;` on Windows) and write a launcher Git and Bun can execute on Windows (e.g. `.cmd` shim alongside Unix script).
  - Fix `Forge.configure()` / `Forge.clone()` so `url.<hub>.insteadOf https://github.com/` uses forward slashes / valid Git URL syntax on Windows and remains strictly fixture-local.
  - Surface child process exit status and stderr on fixture fetch/push failures instead of only timing out after 5 s.
- Port POSIX assumptions inside the pure own-queue cases of `test/land-queue-1.test.ts`, `test/land-queue-2.test.ts`, and `test/land-queue-3.test.ts` (such as `PATH.split(":")` and `#!/bin/sh` drift/hook shims), keeping the `FixContext.fixer` / `fixerFixture` / `privateGit` cases that rely on Linux-only fixer wrappers gated to POSIX.
- Unskip the pure own-queue `describe` blocks on `win32` (and check whether `test/land.test.ts`, which shares `questOnPath`, can also be unskipped cleanly) and verify lost-push accounting, stall and late recovery, and the failed-read control on native Windows.
- Verification: `bun test test/land-queue-1.test.ts test/land-queue-2.test.ts test/land-queue-3.test.ts` and `just check` / `just test` pass on native Windows and on Linux.

## Hosts

- windows - verify native Windows Bun/Git execution of the own-queue suites

## Closes

- [#1647](https://github.com/kixel-ai/quest/issues/1647)
