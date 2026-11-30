# [XS] Decision record opt-in

## Goal

The record sender posts a host's decision records, asked and unasked, to Kixel Quest only after its person opts in through the default-off consent `quest setup` gains, and `quest setup`'s prompt and the README name decision records as part of what that consent sends.
Before opting in, and after opting out, the sender posts none; `quest usage` still reads them locally.

Non-goals: a consent of its own for decisions; gating session records, which the opt-in's epic leaves ungated.

## Plan

Decided 2026-11-30 (maintainer, /quest-run on [#1061](https://github.com/kixel-ai/quest/pull/1061#issuecomment-7269933238)): ✅ decision records, asked and unasked, join the default-off opt-in that `quest/m0/host-metrics/opt-in-setup.md` adds (rejected: leaving them outside the opt-in).

Agent's choices:

- **Its own quest:** asked decisions already post ungated, so the gate lands as soon as the opt-in does rather than waiting on the Worker fold that [unasked decision telemetry](/quest/m0/telemetry/unasked-decisions.md) waits on.
- **Where it checks:** `groupDecisions` in `src/cli/send.ts` builds no decisions when the consent is off, so their GitHub body-history reads stop too; nothing decision-specific is queued, so opting out clears nothing more.

Tests: a host that has not opted in posts its records and no decisions; one that has posts both; opting out stops the next pass's decisions.

## Waiting

- Maintainer: Which of the two default-off consents that `quest setup` gains should cover decision records, which are read from the person's own session transcripts and hold their answers' timing and agreement but none of the words?
  - Transcript consent (Recommended) - per Kixel Quest origin, like the decisions' destination, and already the consent for what quest reads out of transcripts, so a person declining transcripts sends none
  - Host metrics consent - host-wide, beside hardware and command telemetry, so a person can send decisions without transcripts; its prompt's list of what it uploads gains decision records
- kixel-ai/quest: the default-off opt-in that `quest/m0/host-metrics/opt-in-setup.md` plans in [kixel-ai/quest#1058](https://github.com/kixel-ai/quest/pull/1058) lands. Check that `telemetryConfig` exists under `src/cli/` on `main`, then gate on it.
