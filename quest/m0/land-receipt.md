# [S] A merge pick reports what happened to the requested head

## Goal

One `quest merge --land` call tells the caller whether the requested head queued, armed auto-merge, merged, or failed, with enough information to distinguish a delayed queue view from a pick that did nothing.

## Plan

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan [issue 1277](https://github.com/kixel-ai/quest/issues/1277) (rejected: Close). Report whether the pinned merge pick queued the head or armed auto-merge so the caller can tell what happened. [Maintainer decision](https://github.com/kixel-ai/quest/pull/1306#issuecomment-7367211419)

On December 2 the coordinator observed an empty stdout and exit 0 on [PR 1258](https://github.com/kixel-ai/quest/pull/1258), [PR 1284](https://github.com/kixel-ai/quest/pull/1284) and [PR 1302](https://github.com/kixel-ai/quest/pull/1302). Queue membership became visible only on a later status read or second invocation. Those observations do not identify which invocation queued each PR. The issue also reports a stale active hold on another pick.

Trace a single pick from the original and revalidated snapshots to the pinned mutation. `unchanged` rechecks approval and holds but returns the original merge state. `queueHead` distinguishes enqueued and armed, `hold.ts` discards that result, and the CLI success callback is empty. Use the fresh merge state and carry the acknowledged outcome back to the caller. Check whether the mutation response can establish the disposition for that head before adding any status request. Exercise a change from unknown to ready, an already queued head, armed auto-merge, a refusal and a moved head. Preserve the base’s approval rules and distinguish an auto-merge request from observed queue membership.

If the mutation response is lost, carry the state observed by the existing confirmation read into the receipt. Exercise a 502 after enabling auto-merge where confirmation finds the pinned head already in the queue. The receipt must report that head as queued. On a base without a queue, report a direct merge or a confirmation that the pinned head already merged as merged. Cover the Quest-managed queue, GitHub’s queue and the unqueued landing paths.

## Closes

- [#1277](https://github.com/kixel-ai/quest/issues/1277)
