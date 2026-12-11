# [S] Make adaptive batch sizing the default in quest land watch

## Goal

Replace manual per-daemon `--batch-size <N>` tuning in `quest land watch` with automatic, adaptive batch sizing by default as soon as batch-and-bisect lands: size each candidate batch dynamically from live ready queue depth up to a bounded ceiling (with optional `--max-batch-size <N>` override, including `1` to disable batching) and back off temporarily after a bisect failure, ramping back up on green batches.

Non-goals: changing the batch-and-bisect algorithm, atomic fast-forward, or single-active-candidate invariant defined in [Batch-and-bisect merge queue builds in quest land](/quest/m0/land-speculative-queue.md).

## Plan

Decided 2026-12-10 (maintainer, `/quest-import` of [#1786](https://github.com/kixel-ai/quest/issues/1786)):

- ✅ Make adaptive batch sizing the default in `quest land watch` once batch-and-bisect lands, keeping an optional ceiling flag (`--max-batch-size`) rather than requiring operators to hand-tune `--batch-size` per repository (rejected: opt-in pilot behind `--max-batch-size`; keeping static `--batch-size` indefinitely).

Implementation design (`packages/cli/src/land-queue.ts`, `packages/cli/src/land-watch.ts`, `packages/cli/src/main.ts`, `README.md`):

1. **Adaptive controller (`land-queue.ts`):**
   - Persist a small adaptive cap state (e.g., current effective max batch size, bounded in `[1, maxBatchSize]` where default `maxBatchSize` is `8`) in queue state alongside the active candidate.
   - Start each batch with `min(readyCount, currentCap)` so single-PR arrivals still build immediately at size 1 while bursts absorb up to `currentCap`.
   - On a failing batch that triggers bisection (excluding runner infrastructure failures or deferred conflicts), halve `currentCap` (floor `1`); on consecutive green batches (with simple hysteresis so one flaky PR does not oscillate), step `currentCap` back up toward `maxBatchSize`.
   - Replace/update `--batch-size` with `--max-batch-size` (default `8`; `1` forces single-PR mode) so operators need zero per-repo tuning.
2. **Verification:**
   - Unit tests in `test/land-queue*.test.ts` covering burst sizing (`1`, `4`, `8`), backoff on bisect failure, no backoff on runner outage or deferred conflict, green-streak ramp-up with hysteresis, and `--max-batch-size 1` override.
   - Update `README.md` CLI help examples.

## Required

- [Batch-and-bisect merge queue builds in quest land](/quest/m0/land-speculative-queue.md) - ships the batch-and-bisect candidate builder and queue state this controller adapts

## Closes

- [#1786](https://github.com/kixel-ai/quest/issues/1786)
