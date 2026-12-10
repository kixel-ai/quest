# [S] Poll active merge queue builds adaptively in quest land watch

## Goal

Eliminate `daemonLoop`'s fixed 60-second polling sleep (`packages/cli/src/land-daemon.ts:231`) while a merge-queue build or fixer is actively in progress by polling active builds adaptively every 5 to 10 seconds, cutting green-to-land latency from ~30-60 seconds down to under 10 seconds without depending on a `kixel.quest` webhook/SSE stream.

Non-goals: adding a `kixel.quest` webhook/SSE wakeup stream (deferred unless measured sub-5s latency later justifies the extra server endpoint and GitHub App subscription dependency), changing merge-queue concurrency (owned by [Run speculative parallel builds in quest land](/quest/m0/land-speculative-queue.md)), or dropping the post-land base/rules/holds refresh without measuring its real cost first.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` CI velocity overhaul, refined after Round 1 review):

- ✅ **Velocity is #1 priority:** place active-build merge-queue latency reduction in `m0`.
- ✅ **Adaptive active-build polling first (no SSE dependency):** Round 1 verification confirmed that `own.land()` already sets `again = true` (`packages/cli/src/land-queue.ts:755-756`), so `daemonLoop` immediately runs the next pass without a 60s sleep; the actual 30-60s dead time is `daemonLoop` sleeping 60s while a queue build is running (`packages/cli/src/land-daemon.ts:231`). Ship adaptive 5-10s active-build polling first so green-to-land latency drops immediately while keeping `kixel.quest` out of the landing critical path, and measure the post-land `own.landing` refresh separately before changing it.

Implementation design:

1. **Structured daemon pass state (`packages/cli/src/land-daemon.ts`, `packages/cli/src/land-watch.ts`, `packages/cli/src/land-queue.ts`):**
   - Replace `iteration()`'s bare `boolean` return (`again`) with a discriminated state union (`"immediate" | "active" | "idle"`):
     - `"immediate"` when `again === true` (0 ms sleep, matching today's immediate next pass after landing or starting work);
     - `"active"` when at least one queue build (own-queue or GitHub merge group) or land fixer is actively in flight;
     - `"idle"` when no build or fixer is in flight.
2. **Adaptive 5-10s active-build polling (`packages/cli/src/land-daemon.ts`, `packages/cli/src/land-watch.ts`, `packages/cli/src/land-queue.ts`):**
   - In `daemonLoop`, sleep 0 ms on `"immediate"`, a short adaptive interval (5-10 seconds, respecting GitHub API `quota` and backing off smoothly if remaining rate-limit budget is low) on `"active"`, and 60 seconds on `"idle"`.
   - While `"active"` in own-queue mode, prefer lightweight check-status reads (using conditional `ETag` / `If-None-Match` where supported so 304 responses cost zero REST quota) for the active build's commit, running the full pass (rules, PRs, holds) once check state changes or on the 60-second safety-net cadence.
3. **Measure the post-land refresh separately (`packages/cli/src/land-queue.ts:763`):**
   - Because `own.land()` already returns `again = true`, the `if (!build && !own.landing)` skip costs one immediate refresh pass (re-reading base, rules, and holds against the newly landed base) rather than a 60s sleep.
   - Measure that refresh pass's wall time during validation; leave it intact unless measurements show material latency worth threading the landed SHA through `mergePinned`/`landFallback`/`landedCommit` without risking stale-base starts.
4. **Verification:**
   - Add unit tests with mocked clocks (never real host sleeps) in `test/land-watch.test.ts` and `test/land-queue-*.test.ts` covering: `"immediate"` sleeping 0 ms; `"active"` polling every 5-10s and waking to full pass immediately on check completion; `"idle"` sleeping 60s; rate-limit / error backoff preserving exponential backoff on failures; and conditional/lightweight polling during active builds.
   - Measure before/after green-to-land latency and post-land refresh time on a live queue and record the numbers in PR `## Validation`.

## Closes

- [#1743](https://github.com/kixel-ai/quest/issues/1743)

## Related

- [Run speculative parallel builds in quest land](/quest/m0/land-speculative-queue.md) - runs multiple picks concurrently across idle runners
