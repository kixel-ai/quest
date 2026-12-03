# [M] Keep routine Quest reads within GitHub quota

## Goal

Routine Quest reads and waits leave enough GitHub quota for reviews, merges, and other writes across hosts.

## Plan

The incident counted roughly 6,400 Quest transport attempts on the personal token across hosts during the exhausted hour. `github-requests.ts` counts attempts, including requests that may receive an uncharged 304. Use command and operation totals to identify the costly read path, then compare with charged reads. Start with the direct CLI and long-lived waits, reviews, and merge commands. Use existing Worker spend counters while `/forge` is live.

This release blocker can start before Worker retirement. Exhausting the shared token interrupted live reviews and merges. Fix the measured high-volume path that survives cutover. The [payload-only webhook](https://github.com/kixel-ai/quest/pull/1259) moved state ingestion off expensive index refreshes, and Worker retirement removes `/forge`. Keep authorization reads fresh. Compare the same multi-caller workload before and after and keep the results tied to charged requests.

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan the quota work. Measure charged reads and fix the dominant caller that survives cutover, because quota exhaustion blocked reviews and merges. (Rejected: close.) [Maintainer decision](https://github.com/kixel-ai/quest/pull/1308#issuecomment-7367456846)

## Closes

- [#1300](https://github.com/kixel-ai/quest/issues/1300)

## Related

- [Retire the legacy Worker](/quest/m0/visibility/retire-cf-worker.md) - removes the shared proxy.
