# [S] The full test suite passes on a loaded macOS host

## Goal

`just test` passes on a macOS host that other agents keep loaded, without raising any test's timeout.
On 2026-11-30 two full runs on a host at load average 15 to 23 each failed one test that passes alone: `test/lock.test.ts` "a lock refuses a second holder until released, and a killed holder leaves none behind" (its 300 s timeout) and `test/review-classifier.test.ts` "a classifier whose turn fails on its login or usage limit, or replies unusably, passes the turn to the next" (its 20 s timeout).
The fix is at the root cause, in the code or the test, never a retry, a longer timeout, or a looser assertion.

## Plan

- Reproduce each with `just test --all --no-cache` (a cached or change-selected run can skip either test), slowing only the code under test, such as by injecting delays, never by loading the host.
- For the lock test, find which step outlives 300 s: the spawned holder's `held` line, `lockf -k -t 10`, or a `lockFile` call that should return at once. A step with a 10 s bound cannot account for it, so look for a wait with none.
- For the classifier test, find what it waits on in real time that the suite's load stretches past 20 s, and mock that time instead, as `quest context` asks of unit tests.
- Verify the fix with `just test --all --no-cache` on a loaded macOS host.

## Hosts

- macos - both failures came from the parallel suite on a loaded macOS host
