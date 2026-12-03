# [S] Preserve ordered review posts until GitHub lists the status

## Goal

A review post retains its saved copy across a status visibility delay and can be stored once the Worker sees the status.

## Plan

The Worker’s `unordered()` scans all status pages, then gives a missing numeric ID the same permanent refusal as a visible ID with the wrong context or creator. The CLI drops permanently refused resends. The [ordering change](https://github.com/kixel-ai/quest/pull/1253) introduced this path. The [open status writer](https://github.com/kixel-ai/quest/pull/1256) still calls it for numeric orders. Exercise a fresh post and a saved resend with different CLI and Worker listings, then make the ID visible. Use the existing temporary-failure response and retry budget for an unconfirmed ID. Verify that a visible wrong context or creator still yields a permanent refusal and no post.

## Waiting

- Maintainer: Should ordered review posts survive a status that is visible to the CLI but still absent from the legacy Worker’s GitHub listing? [1292](https://github.com/kixel-ai/quest/issues/1292)
  - Plan the Worker fix (Recommended) - A temporary absence currently returns HTTP 400 and a resend can discard its only saved copy. The numeric-order check remains in the open writer PR.
  - Close and accept the cutover window - Retiring the Worker removes this path, at the cost of possible lost review posts until cutover.

## Closes

- [#1292](https://github.com/kixel-ai/quest/issues/1292)
