# [S] The task attribution test controls its gate inputs

## Goal

The older-Quest-on-PATH fixture exercises the checkout’s child gate and its telemetry on a busy host without waiting for that host to become idle.

## Plan

The real-gate fixture introduced in [PR 1127](https://github.com/kixel-ai/quest/pull/1127) clears `QUEST_GATE_ADMITTED`, starts a child and checks that its measurements flow into the parent task. On [PR 1258](https://github.com/kixel-ai/quest/pull/1258) it reached the five-minute suite timeout and passed alone in five seconds. The [macOS suite timeouts](/quest/m0/suite-load-timeouts.md) involve other tests.

Reuse the gate’s injectable host in a test child to control admission while retaining the real child launch, the old Quest first on PATH, and the gate and run records. Keep the host overrides in the fixture. Exercise the fixture without stressing the host or raising its timeout.

## Waiting

- Maintainer: Plan or close the task-attribution fixture’s dependency on idle host resources? [Issue 1271](https://github.com/kixel-ai/quest/issues/1271)
  - Plan (Recommended) - Controlled admission keeps the child-gate assertion and removes an indefinite wait from the regular suite.
  - Close - The live test passes alone, and injecting a host across processes adds fixture code around a path meant to test real launch behavior.

## Closes

- [#1271](https://github.com/kixel-ai/quest/issues/1271)
