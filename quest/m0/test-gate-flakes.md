# [XS] Fix gate-expiry and fail-fast timing flakes in test/test.test.ts

## Goal

Both gate-cancellation tests in `test/test.test.ts` ("expiry of an enclosing process group gate kills a stubborn quest test task" and "fail-fast stops a detached descendant in an enclosed task") pass deterministically under runner load instead of racing kernel process reaping or a tight 5 s wall-clock abort.

Non-goals: adding polling to production `stopGroups()` in `packages/cli/src/gate.ts`, or relaxing the assertions that the stubborn task and detached descendant terminate.

## Plan

Both flakes dropped unrelated PRs from the merge queue ([kixel-ai/quest#1485](https://github.com/kixel-ai/quest/pull/1485) and [kixel-ai/quest#1445](https://github.com/kixel-ai/quest/pull/1445)) in the same gate-cancellation block of `test/test.test.ts`:

- **Gate-expiry reaping race ([#1494](https://github.com/kixel-ai/quest/issues/1494)):** `test/test.test.ts` runs a single synchronous `spawnSync("ps", ["-p", pid, "-o", "stat="])` immediately after `await result` while `vi.useFakeTimers()` is still active. Because `stopGroups()` queues `SIGKILL` to nested PGIDs without blocking on kernel teardown, `ps` can win the race before the killed `sleep 300` transitions to `Z` or disappears. Restore real timers (`vi.useRealTimers()`) after `await result` and wait via `waitFor(...)` with a bounded deadline for the exact child PID to exit or become a zombie (`ps.status !== 0 || ps.stdout.trim().startsWith("Z")`).
- **Fail-fast 5 s abort ([#1479](https://github.com/kixel-ai/quest/issues/1479)):** `test/test.test.ts` passes `AbortSignal.timeout(5_000)` on a nested `systemd-run` + `quest test` + 4 Bun startups + `CANCEL_GRACE` (2,000 ms floor in `packages/cli/src/gate-lifetime.ts`), which already takes ~4.1-4.5 s idle and crosses 5 s under load (exiting 143 instead of 1). Replace the 5 s abort with a generous hang watchdog (matching `scripts/test.ts`'s rule that wall-clock timeouts only catch hangs, or an untimed `AbortController` matching the adjacent test) while keeping both assertions: the nested command exits 1 and the detached descendant is terminated.
- Verify both tests pass repeatedly under a single-core `taskset` run without adding retries or sleeps.

## Closes

- [#1494](https://github.com/kixel-ai/quest/issues/1494)
- [#1479](https://github.com/kixel-ai/quest/issues/1479)
