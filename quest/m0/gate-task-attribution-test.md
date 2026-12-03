# [S] The task attribution test controls its gate inputs

## Goal

The older-Quest-on-PATH fixture exercises the checkout’s child gate and its telemetry on a busy host without waiting for that host to become idle.

## Plan

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan [issue 1271](https://github.com/kixel-ai/quest/issues/1271) (rejected: Close). Control admission in the attribution fixture so a busy host cannot stall the real child-gate check. [Maintainer decision](https://github.com/kixel-ai/quest/pull/1306#issuecomment-7367211419)

The real-gate fixture introduced in [PR 1127](https://github.com/kixel-ai/quest/pull/1127) clears `QUEST_GATE_ADMITTED`, starts a child and checks that its measurements flow into the parent task. On [PR 1258](https://github.com/kixel-ai/quest/pull/1258) it reached the five-minute suite timeout and passed alone in five seconds. The [macOS suite timeouts](/quest/m0/suite-load-timeouts.md) involve other tests.

Reuse the gate’s injectable host in a test child to control admission while retaining the real child launch, the old Quest first on PATH, and the gate and run records. Admission runs in the gate subprocess the run starts, so the override must reach that subprocess, for example through a test entry that becomes the run's gate entry; keep it in the fixture. Exercise the fixture without stressing the host or raising its timeout.

## Hosts

- linux - the fixture runs only on POSIX

## Closes

- [#1271](https://github.com/kixel-ai/quest/issues/1271)
