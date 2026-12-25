# [XS] Quote only the failing steps in quest-land drop alerts

## Goal

A `quest-land` drop alert quotes a bounded plain-text excerpt of each failing job's failing step instead of the tail of the full job logs, so trailing `always()` cleanup or telemetry steps cannot push the failure out of the alert body.

Non-goals: changing the alert wire format, the full log file on disk, or `scripts/ci-alert.ts` (its `failureTail` at line 140 already cuts at the last `##[error]`).

## Plan

Decided 2026-12-25 (triage, /quest-import of [#2604](https://github.com/kixel-ai/quest/issues/2604)): ✅ plan as an [XS] quest required on land-infra-retry-and-step-excerpts.md so it reuses failingStepLog without widening #2598 (rejected: duplicating failingStepLog on main; widening open #2598; closing as low-impact).

[#2598](https://github.com/kixel-ai/quest/pull/2598) fixes only the drop comment (`jobBlocks`). `handBack` still passes the whole `removal.log` to `alerts.drop`, and `alertBody` keeps only its end.

- **Save the excerpts when creating a `Removal`**: both creation sites drop each job's raw `log`, so compute there, in one shared helper, a plain-text excerpt per failing job with `failingStepLog`, and save it on the `Removal`.
  - The sites are `packages/land/src/land-queue.ts:868-887` (Quest's own queue) and `packages/land/src/land-watch.ts:949-998` (GitHub's merge queue).
  - Give each failing job a header (workflow, job, step) and an equal share of the 16 Ki alert body (`packages/land/src/land-alerts.ts:54-61,134`). `alertBody` keeps the end of whatever it gets in the room left after the text, so the shares must fit that room, or it cuts the first job. Cut each excerpt from the front, keeping its header and the error at its end.
  - Redact tokens before cutting, since `redactTokens` may miss a token cut in half.
  - Leave the full log file (`removalLog`, `packages/land/src/land-watch.ts:839-853`) untouched: `repair()` (`packages/land/src/land-recovery.ts:235`) searches it for `quest check` findings.
  - Do not reuse `removal.notice`: its blocks are escaped HTML for the comment, and `announceDrop` deletes it before `handBack` runs.
- **Pass the saved excerpt to `alerts.drop`** instead of the full log file, in `handBack` (`packages/land/src/land-recovery.ts:432`) and in `handle`'s alert for an `unknown` verdict (`packages/land/src/land-watch.ts:1011-1017`), which never reaches `handBack`. Fall back to the full log file only when the removal has no excerpt: an older daemon persisted it, or it has no failing jobs, as in a merge conflict, whose conflicting files only that log lists.
- **Tests**: for both creation sites, restart the daemon between the drop and the handback, then check the alert body when:
  - a failing step is followed by an `always()` step longer than 16 Ki: the body has the failure and none of the later step;
  - several failing jobs share the room: the body has each job's header and error.
- **More tests**: an `unknown` verdict's alert quotes the excerpt, and a merge conflict's alert still lists the conflicting files.

## Closes

- [#2604](https://github.com/kixel-ai/quest/issues/2604)
