# [M] Keep shared ClickHouse test setup within the hook deadline

## Goal

Run the server tests alongside the other gate tasks without timing out before tests reach their assertions.

## Plan

During [the host publisher PR](https://github.com/kixel-ai/quest/pull/2029), two successive calls to `sharedClickHouse()` in `subscription-weights.test.ts` and `backfill.test.ts` hit the 60 s setup deadline on macOS. The phase logs showed `migrate` taking 51,148 and 52,060 ms before teardown. The two earlier full runs passed. The [earlier test setup fix](https://github.com/kixel-ai/quest/pull/1662) already set one query thread and disabled metadata fsync.

Measure startup and migration work separately, identify what still dominates, and reduce or remove repeated setup work. Keep real migration coverage and test isolation. Verify under the existing deadline with the server task and full local suite. Do not raise the timeout or add retries.
