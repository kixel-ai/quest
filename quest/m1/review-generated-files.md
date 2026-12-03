# [M] Keep generated output from crowding out handwritten review changes

## Goal

Reviewers can inspect a handwritten change alongside a large generated update, see what the prompt omitted and retrieve any omitted change inside their existing review environment.

## Plan

`review.ts` currently exports each range using `DIFF_FLAGS` and an empty attribute source. The reported run had an 8.7 MB saved patch. Its exit code did not establish context exhaustion. If adopted, distinguish base-declared generated output from vendored behavior, and test a mixed patch and a candidate that changes its own attributes. A seat with shell-less file access must have an inspectable version of any omitted diff, including a deletion. The separate [reviewer outage proposal](/quest/m0/reviewer-inactivity.md) covers missing diagnostics. Existing code already surfaces `turn.failed` and a bounded stderr tail when available.

## Waiting

- Maintainer: Should large generated changes be presented differently to review seats? [1273](https://github.com/kixel-ai/quest/issues/1273)
  - Plan a generated-file manifest (Recommended) - Trusted base attributes can identify generated output. Listing paths, sizes and provenance leaves room for handwritten changes while keeping the full change inspectable.
  - Plan diagnostics only - Keeping all inline content avoids omission policy, but a large generated file can still crowd out a handwritten edit.
  - Close - The report did not establish that patch size caused the reviewer exit.
- Maintainer: If generated output is summarized, how should review handle vendored changes? [1273](https://github.com/kixel-ai/quest/issues/1273)
  - Keep vendored behavior in scope (Recommended) - An updated dependency may be the entire behavior change. Show its diff or assign a targeted read before counting the seat.
  - Summarize trusted vendored paths too - This reduces prompt size further but requires separate evidence that a reviewer inspected behavior-changing vendor updates.
- Maintainer: Should the failure-diagnostic portion of the large-patch report extend the reviewer-outage work? [1273](https://github.com/kixel-ai/quest/issues/1273)
  - Cover missing error events in the outage work (Recommended) - The current runner already reports terminal errors and bounded stderr. Retaining the last relevant stream error when a run fails covers the gap without duplicating that logic.
  - Limit this import to patch presentation - Keeps the outage work smaller but may leave users with only an exit code when the last error was a stream event.

## Closes

- [#1273](https://github.com/kixel-ai/quest/issues/1273)
