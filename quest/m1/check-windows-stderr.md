# [XS] Windows CLI check tests isolate Quest’s stderr

## Goal

The relative-root and malformed-risk tests continue to detect unexpected Quest diagnostics when Bun is installed by WinGet.

## Plan

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan [issue 1289](https://github.com/kixel-ai/quest/issues/1289) (rejected: Close). Invoke the CLI directly in both Windows stderr tests so WinGet’s launcher warning cannot mask Quest’s diagnostics. [Maintainer decision](https://github.com/kixel-ai/quest/pull/1306#issuecomment-7367211419)

Both cases in `test/init.test.ts` spawn `bun run --silent quest`. WinGet Bun 1.4.5 passed both under direct `bun test`. The repository’s `bun run test` reproduced the alias warning and failed the malformed-risk case with child exit 0. The Windows runners use setup-bun. The [upstream Bun fix](https://github.com/oven-sh/bun/pull/49825) covers the WinGet layout.

Invoke the checkout’s CLI entry point directly in the two cases and keep the exact stderr checks. Verify with the repository’s normal test runner on native WinGet Bun.

## Hosts

- windows - use the native WinGet Bun layout

## Closes

- [#1289](https://github.com/kixel-ai/quest/issues/1289)
