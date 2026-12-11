# [S] Make adaptive batch sizing the default in quest land watch

## Goal

Replace manual per-daemon `--batch-size <N>` tuning in `quest land watch` with automatic, stateless queue-depth batch sizing by default on squash queues once batch-and-bisect has been validated at size 1: size each candidate batch dynamically to `min(readyCount, maxBatchSize)` (with `--max-batch-size <N>` defaulting to `8` for `--method squash` and `1` for `--method merge`, and `--max-batch-size 1` disabling batching) so operators need zero per-repo tuning.

Non-goals: changing the batch-and-bisect algorithm, atomic fast-forward, single-active-candidate invariant, or squash-only batching contract defined in [Batch-and-bisect merge queue builds in quest land](/quest/m0/land-speculative-queue.md), or adding persisted AIMD backoff state before live bisect telemetry shows repeated failing batches costing significant runner time.

## Plan

Decided 2026-12-10 (maintainer, `/quest-import` of [#1786](https://github.com/kixel-ai/quest/issues/1786)), simplified during review to stateless queue-depth sizing without persisted AIMD backoff state:

- ✅ Make adaptive batch sizing the default in `quest land watch` on squash queues once batch-and-bisect runs cleanly at size 1 (`land-speculative-queue.md:59`), keeping `--max-batch-size` as the single optional ceiling flag rather than requiring operators to hand-tune `--batch-size` per repository (rejected: opt-in pilot behind `--max-batch-size`; keeping static `--batch-size` indefinitely).
- Stateless `min(readyCount, maxBatchSize)` avoids adding durable cap state and untuned hysteresis before batch-and-bisect ships; bisection already isolates failing PRs, and backoff can be added as a small follow-up quest if live bisect telemetry warrants it.

Implementation design (`packages/cli/src/land-queue.ts`, `packages/cli/src/land-watch.ts`, `packages/cli/src/main.ts`, `README.md`):

1. **Stateless adaptive sizing (`land-queue.ts`, `main.ts`):**
   - Replace `--batch-size` with `--max-batch-size <N>` (positive integer; defaults to `8` for `--method squash` once the size-1 rollout gate clears, and defaults to `1` for `--method merge`, still rejecting explicit `--max-batch-size > 1` with `--method merge` as a startup usage error per `land-speculative-queue.md:22`).
   - With no active candidate and empty `suspects`, take `min(readyCount, maxBatchSize)` eligible picks so single-PR arrivals build immediately at size 1 while bursts absorb up to `maxBatchSize` with zero extra persisted queue state.
2. **Verification:**
   - Unit tests in `test/land-queue*.test.ts` covering squash default ceiling `8` across queue depths (`1`, `4`, `8`, `>8`), `--method merge` defaulting cleanly to `1` without startup error (while rejecting explicit `--max-batch-size > 1` under `--method merge`), and `--max-batch-size 1` disabling batching.
   - Update `README.md` CLI help examples.

## Required

- [Batch-and-bisect merge queue builds in quest land](/quest/m0/land-speculative-queue.md) - ships the batch-and-bisect candidate builder that must validate cleanly at size 1 before enabling default ceiling 8

## Closes

- [#1786](https://github.com/kixel-ai/quest/issues/1786)
