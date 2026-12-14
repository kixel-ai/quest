# [M] Retire Quest's Antigravity pricing once isolated turns are covered

## Goal

Use token-max as the sole source of Antigravity spend without losing usage from temporary macOS homes or counting a session twice.

## Plan

[The writer verification](https://github.com/kixel-ai/quest/pull/1977) reconciled native and T3 writers, but token-max omitted 10 of 20 saved advice sessions with usage on macOS. A turn with 974,507 input and 36,115 output tokens would lose $1.14102825. In `packages/cli/src/review.ts`, `agySandbox` sets a private home inside the workspace that Quest removes before a later flush.

- Capture priced usage without retaining transcripts or weakening isolation. Compare saved advice, tiebreak and review sessions against token-max after cleanup, including failed turns. Investigate zero-token incomplete records separately. Keep unknown spend incomplete unless zero is verified.
- Verify live native and T3 writers, review, advice and, while present, `quest agent --harness agy` in `v_priced_sessions`. Test that the sender counts each conversation once even when both sources have it.
- Only with coverage proven, remove Quest's reported-token pricing and rates from advise, review, sender and any remaining launcher, updating help, README and tests.

## Waiting

- kixel-ai/token-max: [Support pricing isolated turns](https://github.com/kixel-ai/token-max/issues/490) or confirm how Quest can capture a priced record before cleanup.
