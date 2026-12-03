# [XS] Noninteractive setup reserves stdout for changes

## Goal

Installers can recognize an unchanged `quest setup` rerun by its empty stdout while retaining explicit telemetry consent.

## Plan

Since [PR 1074](https://github.com/kixel-ai/quest/pull/1074), `setupTelemetry` sends the unresolved-preference notice through the same stdout callback as hook changes. A non-TTY run can leave host metrics or transcript consent unset indefinitely.

Exercise initial setup and the identical second invocation with isolated settings and closed stdin. Verify actual changes remain visible, the second run has empty stdout, and neither run records consent from silence.

## Waiting

- Maintainer: For issue [1242](https://github.com/kixel-ai/quest/issues/1242), what should noninteractive setup do with its consent reminder?
  - Plan a stderr reminder (Recommended) - Preserve the opt-in instruction and keep a no-op rerun’s stdout empty.
  - Plan a reminder only when setup writes - A quiet rerun also on stderr requires tracking whether setup changed anything.
  - Close - Downstream installers would have to filter Quest’s prose.

## Closes

- [#1242](https://github.com/kixel-ai/quest/issues/1242)
