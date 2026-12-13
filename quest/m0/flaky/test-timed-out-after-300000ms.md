# [S] Fix the flaky test test-timed-out-after-300000ms

## Goal

Fix `test/review-gateways.test.ts an abort stops the reviewers turn and records no round: test timed out after 300000ms` so it passes reliably, or delete it, and remove its skip.
quest land watch disabled it after the land fixer judged it flaky in
more than one `merge_group` build.

Failing jobs:

- [Job 1](https://github.com/kixel-ai/quest/actions/runs/49098438222/job/151030770384)
- [Job 2](https://github.com/kixel-ai/quest/runs/151048175367)
- [Job 3](https://github.com/kixel-ai/quest/actions/runs/49139634980/job/151161308009)
- [Job 4](https://github.com/kixel-ai/quest/runs/151180603323)

## Plan

[#2012](https://github.com/kixel-ai/quest/pull/2012) fixed the leak behind the 55-minute job hangs. The fake Codex used to install its SIGTERM handler, then block opening the readiness FIFO. A handler can't run during that open, so the fake survived Bun's timeout SIGTERM and outlived the test. It now opens the FIFO first, and the test aborts its round on teardown.

The stall is still unexplained. At the timeout, the fake was blocked opening the FIFO with no reader, while `pipeReceipt`'s `cat` never settled. The open has no reader only if `cat` never opened the FIFO, for example because it was stuck between fork and exec. If `cat` had exited, the receipt would have settled and the test would have moved on.

These runs didn't reproduce it:

- macOS, with background QoS.
- Linux, pinned to one core.
- Three copies sharing one core.
- `--parallel` and `scripts/test.ts`.
- All 13 review files in one process.
- A 1,200-iteration Bun FIFO and `execFile` stress script.

Failure rate: 2 of about 30 `merge_group` builds after [#1964](https://github.com/kixel-ai/quest/pull/1964).
