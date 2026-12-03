# [XS] Windows CLI check tests isolate Quest’s stderr

## Goal

The relative-root and malformed-risk tests continue to detect unexpected Quest diagnostics when Bun is installed by WinGet.

## Plan

Both cases in `test/init.test.ts` spawn `bun run --silent quest`. WinGet Bun 1.4.5 passed both under direct `bun test`. The repository’s `bun run test` reproduced the alias warning and failed the malformed-risk case with child exit 0. The Windows runners use setup-bun. The [upstream Bun fix](https://github.com/oven-sh/bun/pull/49825) covers the WinGet layout.

Invoke the checkout’s CLI entry point directly in the two cases and keep the exact stderr checks. Verify with the repository’s normal test runner on native WinGet Bun.

## Hosts

- windows - use the native WinGet Bun layout

## Waiting

- Maintainer: Plan or close the CLI test failure with WinGet Bun? [Issue 1289](https://github.com/kixel-ai/quest/issues/1289)
  - Plan (Recommended) - Direct CLI invocation keeps both assertions and fixes a reproduced failure for Windows contributors.
  - Close - The upstream Bun fix addresses the alias and the release runners already use setup-bun.

## Closes

- [#1289](https://github.com/kixel-ai/quest/issues/1289)
