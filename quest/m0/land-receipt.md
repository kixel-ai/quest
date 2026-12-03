# [S] A merge pick reports what happened to the requested head

## Goal

One `quest merge --land` call tells the caller whether the requested head queued, armed auto-merge, or failed, with enough information to distinguish a delayed queue view from a pick that did nothing.

## Plan

On December 2 the coordinator observed an empty stdout and exit 0 on [PR 1258](https://github.com/kixel-ai/quest/pull/1258), [PR 1284](https://github.com/kixel-ai/quest/pull/1284) and [PR 1302](https://github.com/kixel-ai/quest/pull/1302). Queue membership became visible only on a later status read or second invocation. Those observations do not identify which invocation queued each PR. The issue also reports a stale active hold on another pick.

Trace the initial snapshot, pinned mutation result and first observed queue or arm state. `queueHead` distinguishes enqueued and armed, `hold.ts` discards that result, and the CLI success callback prints nothing. Exercise immediate queueing, an already queued head, armed auto-merge before checks finish, delayed visibility, a refusal and a moved head. Preserve the base’s approval rules and identify the head in the receipt.

## Waiting

- Maintainer: For issue [1277](https://github.com/kixel-ai/quest/issues/1277), should the landing command report each pinned pick’s disposition?
  - Plan (Recommended) - Several live picks were indistinguishable from a no-op without a second command.
  - Close - Keep success silent and make callers reconstruct the outcome from later status.
- Maintainer: For issue [1277](https://github.com/kixel-ai/quest/issues/1277), what evidence should a successful queue receipt require?
  - Use a head-specific forge acknowledgment (Recommended) - Request queue or arm state in the mutation response and reconcile an ambiguous result with a bounded read, avoiding a second write.
  - Always confirm by a separate read - Every pick pays for another request and a delayed read may still be inconclusive.

## Closes

- [#1277](https://github.com/kixel-ai/quest/issues/1277)
