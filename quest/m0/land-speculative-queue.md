# [L] Run speculative parallel builds in quest land

## Goal

`quest land watch` runs up to `N` speculative stacked queue candidates concurrently across all idle runners (both in `ownPass` in `packages/cli/src/land-queue.ts` and alongside GitHub Merge Queue rulesets configured with concurrency > 1), eliminating the 1-build-at-a-time serial cap so multi-runner repositories saturate available runner capacity instead of queueing PRs behind a single active build.

Non-goals: merging PRs out of pick order, weakening the tested-tree equality guarantee before landing, or changing per-repository host runner allocation (which lives in host configuration).

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` CI velocity overhaul):

- ✅ **Velocity is #1 priority:** place speculative/parallel merge queue execution in `m0` so multi-runner hosts build `N` stacked candidates in parallel instead of leaving runners idle behind one serial build.
- ✅ **Speculative stacking with exact-tree landing:** stack pick `k+1` onto the expected merge commit of pick `k`. When pick `k` passes and lands, pick `k+1` already includes `k` and lands immediately on green with zero rebuild; when pick `k` fails, times out, conflicts, or is evicted, cancel and restack downstream builds `> k` onto the real base without penalizing their retry budgets.

Implementation design:

1. **Multi-build state and concurrency flag (`packages/cli/src/land-queue.ts`, `packages/cli/src/land-watch.ts`, `packages/cli/src/main.ts`, `packages/core/src/core/manifest.ts`):**
   - Add a configurable concurrency limit (`--concurrency <N>` on `quest land watch`, overridable or defaultable from base `quest.toml` `[land] concurrency`, defaulting to `1` for safe opt-in rollout across repositories).
   - Replace the single persisted `Build` in `queue.json` with an ordered array `builds: Build[]` (length `<= concurrency`). Each `Build` records its `base` (real `plan.base.sha` for index `0`, or the speculative merge commit of index `i - 1`), `branch` (`quest-queue/<base>/<pr>`), `test: { commit, tree }`, `started`, and `parentNumber` (for speculative children).
   - Keep `prune()` preserving every branch in `builds` and cleaning up any orphaned `quest-queue/<base>/*` branch on startup.
2. **Concurrent speculative start (`ownPass` in `packages/cli/src/land-queue.ts`):**
   - While `builds.length < concurrency` and eligible unheld, non-parked picks remain in `plan.queue`, create the next speculative merge commit on top of the previous active build's `test.commit` (or `plan.base.sha` when `builds` is empty), push `quest-queue/<base>/<pr>`, and append to `builds`.
   - When a speculative merge hits a conflict against an upstream speculative commit (not the real base), do not eject or run the fixer against an unlanded speculative parent; either pause stacking past the conflict until the parent resolves, or drop/fix only once the conflict reproduces at index `0` against real `plan.base.sha`.
3. **Ordered landing and zero-rebuild promotion (`packages/cli/src/land-queue.ts`):**
   - Only index `0` (whose `base` equals real `plan.base.sha`) may land.
   - Once index `0` lands as `landedSha` (with tree `landedTree`), check index `1`: if index `1`'s recorded parent tree equals `landedTree` (exact tree match, whether index `0` landed via GitHub merge API or fallback fast-forward), update index `1`'s effective base to `landedSha` and promote it to index `0` without cancelling its workflow run. If index `1` is already green on that exact tree, land it immediately on the same pass (preserving exact tested-tree verification via `prepareHead` / `landFallback`).
   - If index `0`'s landed tree differs from what index `1` was stacked on, or if `plan.base.sha` moved externally, cancel and clear downstream builds and rebuild them on the actual `plan.base.sha`.
4. **Failure invalidation and retry isolation (`packages/cli/src/land-queue.ts`, `packages/cli/src/land-watch-fix.ts`):**
   - If build `k` fails checks, times out, is ejected, or leaves the queue (disarmed, held, head changed, closed):
     - Drop or end build `k` cleanly as today (only index `0` failures trigger base-parking or fixer drops immediately; if a speculative build `k > 0` fails while an earlier build `< k` is still running, either wait for `< k` to resolve before blaming `k` or retest `k` on real base so an upstream bug never misblames a downstream PR).
     - Cancel and delete branches for all downstream builds `> k`, without recording a removal or incrementing `REQUEUE_LIMIT` for them, then restack them onto the surviving tip.
5. **GitHub Merge Queue concurrency compatibility (`packages/cli/src/land-watch.ts`, `.github/workflows/queue-build.yml`):**
   - Audit `watchPass` and `queue-build.yml` for GitHub Merge Queue rulesets configured with `max_entries_to_build > 1`: update `queue-build.yml`'s `merge_group` pick inspection so a speculative merge group containing earlier queued PR commits checks each PR's commit against its own parent rather than assuming a single-commit diff from `merge_group.base_sha`, remove the single-PR concurrency assumption in comments, and ensure `watchPass` ignores cancelled speculative `merge_group` removals caused by an earlier group failing rather than spawning spurious fixers.
6. **Status checks and queue telemetry (`packages/cli/src/land-queue.ts`, `packages/cli/src/land-events.ts`):**
   - Update `quest queue` check summaries so speculative builds show their position and parent (e.g. `Building speculatively (#2 behind #123)`), and emit accurate `queueReporter` transitions per candidate.
7. **Verification:**
   - Add unit and state-machine tests in `test/land-queue-*.test.ts` and `test/land-watch.test.ts` covering: starting `N` concurrent stacked builds, index `0` landing + instant landing of already-green index `1`, index `0` landing while index `1` is still running (no cancellation), index `0` failing + clean cancellation/restack of downstream builds with zero `REQUEUE_LIMIT` cost, speculative conflict deferred until real base, external base push invalidation, crash/restart recovery mid-stack, and `concurrency = 1` preserving serial behavior.
   - Measure before/after queue throughput on a multi-PR backlog and record results in PR `## Validation`.

## Closes

- [#1742](https://github.com/kixel-ai/quest/issues/1742)

## Related

- [React to merge queue check completion and drop post-land idle skip](/quest/m0/land-event-driven-watch.md) - removes per-PR polling and post-land idle gaps alongside parallel stacking
- [Park base-blamed PRs in quest land until the base advances](/quest/m0/land-base-parking.md) - prevents a broken base from wasting parallel runner capacity on doomed PRs
