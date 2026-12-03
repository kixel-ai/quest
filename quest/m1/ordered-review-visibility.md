# [S] Preserve ordered review posts until GitHub lists the status

## Goal

A review post retains its saved copy across a status visibility delay and can be stored once the Worker sees the status.

## Plan

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan [the legacy Worker fix](https://github.com/kixel-ai/quest/issues/1292). A temporary gap in GitHub’s listing can permanently discard a saved review while this endpoint still serves writers.

The [ordering change](https://github.com/kixel-ai/quest/pull/1253) introduced the Worker check. Its status listing can lag the CLI listing. After pagination, `unordered()` gives an absent numeric ID the same permanent refusal as a visible ID with the wrong context or creator. A permanent refusal can discard a saved resend. The [status writer PR](https://github.com/kixel-ai/quest/pull/1256) fixes the CLI comparison. Hosts posting directly to `/ingest/reviews` bypass the Worker check.

While legacy `/reviews` remains in use, reuse its temporary verification response and the caller's existing send policy for a missing status. Confirm storage after the ID appears, including a resend of a saved post, and keep permanent refusal for a visible status with the wrong context or creator. Retire this work if the Worker write path is removed first.

## Closes

- [#1292](https://github.com/kixel-ai/quest/issues/1292)
