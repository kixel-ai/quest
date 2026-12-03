# [S] A merge pick reports what happened to the requested head

## Goal

One `quest merge --land` call tells the caller whether the requested head queued, armed auto-merge, or failed, with enough information to distinguish a delayed queue view from a pick that did nothing.

## Plan

On December 2 the coordinator observed an empty stdout and exit 0 on [PR 1258](https://github.com/kixel-ai/quest/pull/1258), [PR 1284](https://github.com/kixel-ai/quest/pull/1284) and [PR 1302](https://github.com/kixel-ai/quest/pull/1302). Queue membership became visible only on a later status read or second invocation. Those observations do not identify which invocation queued each PR. The issue also reports a stale active hold on another pick.

Trace a single pick from the original and revalidated snapshots to the pinned mutation. `unchanged` rechecks approval and holds but returns the original merge state. `queueHead` distinguishes enqueued and armed, `hold.ts` discards that result, and the CLI success callback is empty. Use the fresh merge state and carry the acknowledged outcome back to the caller. Check whether the mutation response can establish the disposition for that head before adding any status request. Exercise a change from unknown to ready, an already queued head, armed auto-merge, a refusal and a moved head. Preserve the base’s approval rules and distinguish an auto-merge request from observed queue membership.

## Waiting

- Maintainer: Plan or close the silent success on a pinned merge pick? [Issue 1277](https://github.com/kixel-ai/quest/issues/1277)
  - Plan (Recommended) - The command discards a distinction its helper already has, leaving operators unsure whether their head queued or armed.
  - Close - Later status and watcher reconciliation already cover delayed queue visibility, and the reports cannot prove a lost mutation.

## Closes

- [#1277](https://github.com/kixel-ai/quest/issues/1277)
