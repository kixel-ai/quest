# [M] Replace runSeats abort-and-restart with live per-seat failover in quest review

## Goal

Replace `runSeats`'s abort-and-restart failover in `quest review` so a recoverable seat skip (`ReviewerUnavailableError`, e.g., usage limit or decline) fills only the skipped seat with the next eligible ladder model while letting the healthy in-flight sibling complete uninterrupted, keeping fail-fast cancellation for policy refusals, user interrupts, and terminal outages, with a regression test proving a cancelled sibling never produces a `SeatFailure`.

## Plan

Decided 2026-12-18 (maintainer, `/quest-import` of [#2217](https://github.com/kixel-ai/quest/issues/2217)):

- ✅ Implement live per-seat failover in `runSeats` (rejected: diagnostics-only `noResult` logging, closing).
- Code inspection refuted the issue's headline cancellation-bug hypothesis: `runSeats()` (`packages/cli/src/review.ts`) already guards `if (controller.signal.aborted) throw error;` and reports `controller.signal.reason`, so an aborted sibling does not overwrite the initiating error. The real defect is that `runSeats` aborts and discards a healthy in-flight sibling on a recoverable seat skip (`ReviewerUnavailableError` / `ReviewLimitError` / `ReviewDeclinedError`) and restarts both seats from scratch.

Implementation notes:

- Refactor the seat scheduling loop between `runSeats` and its caller in `packages/cli/src/review.ts` so each seat can independently fail over to the next eligible cross-family backup model when it throws a recoverable `ReviewerUnavailableError` (recording the skip in `passedOver`/`down` as before) without aborting healthy sibling seats already in flight.
- Preserve fail-fast cancellation across all in-flight seats for policy refusals (`ProviderRefusal`), user interrupts (`stop` signal), non-recoverable `SeatFailure`s, and terminal outages where no eligible backup remains to fill the required seat count.
- Ensure no orphan child process survives cancellation, no cancelled seat disqualifies its model or advances reviewed range, and usage accounting does not double-count.
- Add deterministic synchronization-based regression tests (no sleeps, matching existing readiness-barrier patterns) covering: (1) a healthy sibling held in flight while the other seat hits a typed usage limit and seamlessly fails over to the cross-family backup on the same head, (2) proof that a cancelled sibling never produces a `SeatFailure` when a terminal outage/abort occurs, (3) a genuine sibling `noResult` control, and (4) a no-backup outage with clean process teardown.

## Closes

- [#2217](https://github.com/kixel-ai/quest/issues/2217)

## Related

- [Distinguish Codex capacity and ambiguous RETRIED_429 errors from usage limits in quest review](/quest/m0/review-codex-capacity-classifier.md) - sibling `quest review` classifier work
- [Retry a single transient reviewer crash or missing result once in-process in quest review](/quest/m0/review-transient-seat-retry.md) - sibling `quest review` retry work
