# [S] Signal readiness in the reviewer abort test

## Goal

The reviewer cancellation test aborts only after the fake reviewer has installed its handlers and published a complete PID. A reviewer that exits before readiness fails the test with its error.

## Plan

The [December 12 audit](https://github.com/kixel-ai/quest/pull/1892) found repeated startup races in [Windows stop tests](https://github.com/kixel-ai/quest/pull/1622) and the [retried-limit test](https://github.com/kixel-ai/quest/pull/1745). The abort case in `test/review-gateways.test.ts` still polls every 20 ms for the PID file. Creation can precede the write, and a failed launch can leave the poll running until the test times out.

- Have `test/review-fakes.ts` signal this case after installing its handler, carrying the PID in a complete message. Reuse the existing fake readiness mechanism where supported. Preserve the other `FAKE_HANG` cases and the simulated slow shutdown.
- Stop waiting on early review completion and dispose of the readiness channel on every exit. Test both orderings without host delays. Keep the assertions that cancellation waits for process exit and records no review session.
