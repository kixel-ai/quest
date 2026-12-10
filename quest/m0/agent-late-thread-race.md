# [S] Make the lost-record agent test await its fake instead of the wall clock

## Goal

`test/agent.test.ts` "an agent whose record is lost is killed rather than left running untracked" passes however slowly the host runs it.

Non-goals: raising timeouts, retrying, or loosening its assertions.

## Plan

Found by [kixel-ai/quest#1741](https://github.com/kixel-ai/quest/pull/1741), which fixed the same race in "a native codex run waits out a retried 429". The test polls the fake Codex's call log with `waitFor`'s 1 s default, which a slow child startup outlasts, and the `late-thread` fake announces its thread on a 500 ms timer that the test must beat in deleting the agent's state.

- Have the `late-thread` fake connect back once logged, as `sleeping` does, and announce its thread only when the test answers after deleting the state, so neither side waits on the clock.
- Verification: the test fails on the old code with an injected startup delay in the fake and passes after.
