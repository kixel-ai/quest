# [M] End a silent review seat with its last known failure

## Goal

An unattended reviewer that stops making progress releases the seat and reports an outage with enough evidence for the caller to recover.

## Plan

The shared subprocess runner forwards cancellation and waits for exit. It has no inactivity deadline. Codex records `turn.failed` but can remain connected after a stream error. Measure quiet intervals from completed reviews before choosing a budget. Reset it on recognized progress, distinguish a terminal error from retry chatter, and preserve bounded diagnostics and available session usage. Honor reported quota cooldowns. Exercise silence after startup, slow genuine progress, a terminal failure, caller cancellation and subprocess cleanup on supported platforms using a controlled child and clock. A healthy seat’s runtime can exceed the silence budget. The [connection retry proposal](/quest/m0/codex-provider-retries.md) covers the provider’s own reconnect loop.

## Waiting

- Maintainer: Should the failure-diagnostic portion of the large-patch report extend the reviewer-outage work? [1273](https://github.com/kixel-ai/quest/issues/1273)
  - Cover missing error events in the outage work (Recommended) - The current runner already reports terminal errors and bounded stderr. Retaining the last relevant stream error when a run fails covers the gap without duplicating that logic.
  - Limit this import to patch presentation - Keeps the outage work smaller but may leave users with only an exit code when the last error was a stream event.
- Maintainer: Should a silent reviewer eventually release its seat? [1269](https://github.com/kixel-ai/quest/issues/1269)
  - Plan an inactivity deadline (Recommended) - Reported seats held reviews for over an hour. Recognized progress can extend a healthy turn while retry chatter cannot hold the seat indefinitely.
  - Close and rely on provider failures - Simpler, but an open connection can go silent after the provider has stopped responding.
- Maintainer: Which seats should receive the inactivity deadline? [1269](https://github.com/kixel-ai/quest/issues/1269)
  - Start with Codex review seats (Recommended) - Both reported incidents involve Codex. Calibrate silence against successful Codex sessions before widening the rule.
  - Apply it to every review harness - Covers similar failures immediately, but each harness needs a reliable progress signal and silence measurements.

## Closes

- [#1269](https://github.com/kixel-ai/quest/issues/1269)
