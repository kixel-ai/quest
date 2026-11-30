# [S] Flaky agent stop --all test

## Goal

`test/agent.test.ts`'s "stop --all ends every agent in the repository and deletes the spawn's state" passes every time `just test` runs it, with the root cause fixed rather than retried or given longer timeouts.

## Plan

Decided 2026-11-30 (maintainer, /quest-run): ✅ keep this follow-up (rejected: dropping it); it blocks other agents' `just test`, so it starts right after [#1088](https://github.com/kixel-ai/quest/pull/1088) lands.

It failed once in a full `just test` run on a loaded host (while adding the decision key's `surfaced`, a change touching no agent code) and passed twice alone; the failing assertion was not captured. Reproduce it by slowing only the code under test (pin the test to one core with `taskset`, or inject a delay between the fake harness's first call and its sleep), read which assertion fails, and fix the race in `quest agent stop --all` or the test's wait.
