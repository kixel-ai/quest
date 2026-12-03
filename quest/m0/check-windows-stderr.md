# [XS] Windows CLI check tests isolate Quest’s stderr

## Goal

The relative-root and malformed-risk tests continue to detect unexpected Quest diagnostics when Bun is installed by WinGet.

## Plan

Both cases in `test/init.test.ts` spawn `bun run --silent quest`. On Windows with WinGet Bun 1.4.5, both passed under direct `bun test`; the repository’s `bun run test` entry point reproduced the alias warning and failed the malformed-risk case with child exit 0. The [upstream Bun fix](https://github.com/oven-sh/bun/pull/49825) is open. The [scheduled Windows run](/quest/m0/scheduled-green/README.md) checks a different installation and [PR 1282](https://github.com/kixel-ai/quest/pull/1282) covers gateway fixtures.

Retain exact stderr checks and verify both cases via the repository’s normal test runner on native Windows. Keep the WinGet nested invocation as the upstream reproduction.

## Hosts

- windows - use the native WinGet Bun layout

## Waiting

- Maintainer: For issue [1289](https://github.com/kixel-ai/quest/issues/1289), how should Quest handle the WinGet Bun warning in its CLI tests?
  - Plan direct CLI invocation (Recommended) - These tests exercise Quest’s diagnostics and root handling, both preserved by launching its entry point directly.
  - Plan an upstream release retest - Keep the current invocation and hold the quest until a released Bun passes it.
  - Close as upstream-only - Accept local suite failures while Bun’s fix is pending.

## Closes

- [#1289](https://github.com/kixel-ai/quest/issues/1289)
