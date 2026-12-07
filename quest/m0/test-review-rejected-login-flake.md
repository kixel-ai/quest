# [XS] Fix rejected-login seat-scheduling race in test/review.test.ts

## Goal

`test/review.test.ts` "a login the API rejects fails as logged out, whatever the status check said" passes deterministically on every run instead of flaking (~2/10 runs) when the healthy peer seat finishes turn 1 and begins resuming before the rejected seat's error aborts it.

Non-goals: delaying production cancellation of sibling seats or weakening outage/logged-out assertions.

## Plan

Dropped [kixel-ai/quest#1445](https://github.com/kixel-ai/quest/pull/1445) from the merge queue: `test/review.test.ts` runs both `codex` and `claude` concurrently with `FAKE_FAILS` targeting one harness, then asserts across *both* seats' recorded turns that no argv contains `--resume` or `resume`. Because the healthy seat's local fake script has no synchronization, it can finish turn 1 and enter `reviewer.resume()` before the failing seat exits and aborts the sibling.

- Scope the no-resume assertion in that test to the rejected seat's turns (and keep asserting that the run fails as logged out with no fallback seat started), since sibling cancellation on outage is already deterministically verified with FIFO latches in `test/review.test.ts` and `test/review-rounds.test.ts`.
- Verify all host-thread and status variants pass repeatedly without retries or sleeps.

## Closes

- [#1478](https://github.com/kixel-ai/quest/issues/1478)
