# [XS] Decision record opt-in

## Goal

The record sender posts a host's decision records, asked and unasked, to Kixel Quest only after its person opts in through the per-origin transcript consent `quest setup` and `quest login` gain, and their prompt and the README name decision records as part of what that consent sends.
Before opting in, and after opting out, the sender posts none; `quest usage` still reads them locally.

Non-goals: a consent of its own for decisions; gating session records, which the opt-in's epic leaves ungated.

## Plan

Decided 2026-11-30 (maintainer, /quest-run on [#1061](https://github.com/kixel-ai/quest/pull/1061#issuecomment-7269933238)): ✅ decision records, asked and unasked, join the default-off opt-in that `quest/m0/host-metrics/opt-in-setup.md` adds (rejected: leaving them outside the opt-in).

Decided 2026-11-30 (maintainer, /quest-run on [#1061](https://github.com/kixel-ai/quest/pull/1061#issuecomment-7270318738)): ✅ per-origin transcript consent covers decision records, since they are read from the person's transcripts and sent to that origin, so a person who declines transcripts sends none (rejected: host-metrics consent).

Agent's choices:

- **Its own quest:** asked decisions already post ungated, so the gate lands as soon as the opt-in does rather than waiting on the Worker fold that [unasked decision telemetry](/quest/m0/telemetry/unasked-decisions.md) waits on.
- **Where it checks:** `groupDecisions` in `src/cli/send.ts` builds no decisions when the origin's transcript consent is off, so their GitHub body-history reads stop too; nothing decision-specific is queued, so opting out clears nothing more.

Tests: an origin without transcript consent is posted its records and no decisions; one with it is posted both; opting out stops the next pass's decisions.

## Waiting

- kixel-ai/quest: the default-off opt-in that `quest/m0/host-metrics/opt-in-setup.md` plans in [kixel-ai/quest#1058](https://github.com/kixel-ai/quest/pull/1058) lands. Check that `telemetryConfig` exists under `src/cli/` on `main`, then gate on it.
