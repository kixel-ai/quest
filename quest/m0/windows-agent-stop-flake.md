# [S] Fix Windows waitFor flake in agent stop test

## Goal

Eliminate the intermittent Windows `waitFor` timeout in `test/agent.test.ts` ("stop ends a live agent, which reports it as stopped") by replacing the 1s default polling wait on live fake-agent startup with a deterministic readiness check, verified under both isolated and full parallel `bun test` runs on Windows.

Non-goals: masking the flake by blindly bumping `waitFor`'s timeout or adding retries, or changing production `quest agent stop` behavior unless a real Windows stop/report race is confirmed.

## Plan

Decided 2026-12-07 (maintainer, `/quest-import` of [kixel-ai/quest#1563](https://github.com/kixel-ai/quest/issues/1563)): ✅ plan in `m0` on Windows as active Windows test-suite flake.

Verified on `main`:

- `test/agent.test.ts:581-607` starts a live fake `claude` agent (`FAKE_MODE=sleep`), then calls `waitFor(() => { expect(readdirSync(records)).toHaveLength(1); expect(s.calls()).toHaveLength(1); })` at line 586 before running `quest agent stop`.
- `test/stubs.ts:41` sets `waitFor`'s default `timeout` to `1000` ms, which is tight for spawning a detached Bun + fake-CLI child process on Windows under full parallel `bun test` load (the reported run failed at `waitFor` after 4.3s total test wall time while passing alone in 817ms).

Implementation notes:

- Synchronize fake-agent readiness deterministically (following the readiness-handshake pattern used in [kixel-ai/quest#1494](https://github.com/kixel-ai/quest/pull/1494)) instead of relying on a 1s wall-clock poll for child process startup, and check sibling `waitFor` calls on live child spawns in `test/agent.test.ts` for the same startup race.
- Slow only the code under test (injecting a delay in one stage at a time: startup, stop request, child exit, terminal `stopped` report, cleanup; never loading host CPU) to verify whether any real Windows stop/report race exists beyond startup latency.
- Keep all existing assertions (second start refused while running, stop exits 0, started process exits 1 with `outcome stopped`, empty `records` directory, second stop reports `no agent running`) and verify on Windows in both isolated runs and full `mise exec -- bun run test`.

## Hosts

- windows

## Closes

- [#1563](https://github.com/kixel-ai/quest/issues/1563)
