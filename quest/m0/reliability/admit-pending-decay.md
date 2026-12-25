# [XS] Decay each admitted agent's pending memory reservation

## Goal

Decay each admitted agent's pending memory reservation linearly to zero over `PENDING_MS` (reusing the gate's existing fade while keeping the JSON schema unchanged), so a burst of admitted agents no longer blocks new admissions for a full five minutes once CPU backpressure is in place.

## Plan

Decided 2026-12-25 (maintainer, `/quest-import`): ✅ decay each reservation linearly over `PENDING_MS`, after CPU-saturation backpressure lands (rejected: releasing a ticket on the first gated command, which cannot identify which agent gated and erases reservations under normal command volume; shortening `PENDING_MS` as a hard cutoff; keeping flat five-minute reservations and closing).

Implementation:

- **`capacity()` (`packages/cli/src/ci/admission.ts:52-57`)**: replace `pending * need` with `need` times the sum of `max(0, 1 - |now - number| / PENDING_MS)` over the same tickets, with `now` from `agents.now()`. A ticket's `number` is its admission time in milliseconds. Share the fade with `blocked()` (`packages/cli/src/ci/gate.ts:320-321`) instead of copying it.
- **Why linear**: a reservation is 100% at 0 s, 56% at 133 s, and 12% at 265 s, the median and third-quartile time to a first gated command among the agents that gated anything (`packages/cli/src/ci/admission.ts:11-15`). Update that comment and the `admit` doc comment, which describe a flat count.
- **Schema**: `pending` stays the integer count of unexpired tickets in `--probe`, and `memory.headroom` reflects the decayed reservations. The macOS first-agent exception still keys on `pending === 0`.
- **Docs**: `docs/gate.md:155-194`, where `headroom` and admission are described as flat for five minutes.
- **Tests (`packages/cli/test/admission.test.ts:37`)**: a simultaneous fan-out is still held to the host's memory, reservations shrink at several ages, a clock stepped backward still expires them, and `--probe` prints an integer `pending` beside decayed `headroom`.
- **Verification**: compare host admission waits and gate memory waits before and after, and record in the PR whether loosening admission only shifts the waiting into the command gate.

## Required

- [Add CPU-saturation backpressure to quest gate and admit --probe](/quest/m0/reliability/gate-cpu-saturation-backpressure.md) - edits admission `capacity()` and adds CPU backpressure before loosening memory admission

## Closes

- [#2610](https://github.com/kixel-ai/quest/issues/2610)

## Related

- [Extract quest admit and split wait, setup, and hook into clean subcommands](/quest/m1/cli-redesign/subcommand-cleanup-admit-wait-setup-hook.md) - renames `quest gate admit` to `quest admit`
