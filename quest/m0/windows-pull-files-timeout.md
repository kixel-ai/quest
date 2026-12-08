# [S] Eliminate redundant git spawns in test/pull-files.test.ts on Windows

## Goal

Eliminate redundant `git init`, `git remote add`, and repeated repository-discovery spawns in `test/pull-files.test.ts` (using `test/fixture.ts`'s template-backed `initRepository()` and `configure()`) and assert exit code 0 before `JSON.parse` so both `quest pr list` cases pass well under Bun's 5 s default timeout on native Windows.

Non-goals: raising Bun's per-test timeout or replacing real Git checkout assertions with pure mocks.

## Plan

`test/pull-files.test.ts` already runs `cli()` in-process (`await main(args, out)`), so the 5 s timeout on Windows comes from spawning 6-7 synchronous `git` processes per test case (`checkout()` calls `git init` and `git remote add` from scratch instead of using `test/fixture.ts`'s cached template, and repeated `cli()` calls re-run `git config` / `git rev-parse --show-prefix`). Additionally, `JSON.parse(listed.stdout)` runs without checking `listed.code === 0`, producing a secondary `Unexpected EOF` error on timeout or failure.

- Measure fixture setup vs command lookup separately on native Windows.
- Replace `checkout()`'s `git init` + `git remote add` spawns in `test/pull-files.test.ts` with `initRepository()` + `configure()` from `test/fixture.ts` (0 `git` spawns) and reuse fixtures / isolate repeated setup while keeping real Git checkouts for the integration assertions.
- Preserve both the no-forge-request assertion (off GitHub / non-GitHub origin) and the parent-not-fork routing assertions.
- Assert `listed.code === 0` before `JSON.parse(listed.stdout)` so any failure reports the real exit status and stderr.
- Verification: `bun test test/pull-files.test.ts` and `just check` / `just test` pass cleanly on native Windows under Bun's default 5 s timeout.

## Hosts

- windows - measure and verify under native Windows process startup cost

## Closes

- [#1643](https://github.com/kixel-ai/quest/issues/1643)
