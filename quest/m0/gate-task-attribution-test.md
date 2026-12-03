# [S] The task attribution test controls its gate inputs

## Goal

The older-Quest-on-PATH fixture exercises the checkout’s child gate and its telemetry on a busy host without waiting for that host to become idle.

## Plan

The real-gate fixture introduced in [PR 1127](https://github.com/kixel-ai/quest/pull/1127) clears `QUEST_GATE_ADMITTED`, starts a child and checks that its measurements flow into the parent task. On [PR 1258](https://github.com/kixel-ai/quest/pull/1258) it reached the five-minute suite timeout and passed alone in five seconds. The [macOS suite timeouts](/quest/m0/suite-load-timeouts.md) involve other tests.

Control the load and memory readings used for this invocation while retaining the real child command, the broken older Quest first on PATH, and the gate and run records. Exercise the fixture without stressing the host or raising its timeout.

## Waiting

- Maintainer: For issue [1271](https://github.com/kixel-ai/quest/issues/1271), should the attribution fixture control admission while retaining its real child gate?
  - Plan (Recommended) - It can prove the same attribution across a process boundary without consuming a busy host’s admission window.
  - Close - Keep the fixture dependent on sufficient idle resources.

## Closes

- [#1271](https://github.com/kixel-ai/quest/issues/1271)
