# [S] Send each unit's digest and pass flag from quest test

## Goal

On a host with `hostMetrics` on, every unit `quest test` logs under `cache-savings/` carries `digest`, `passed`, `lookedUpAt`, and `finishedAt`, and they reach `cache_savings` through the hourly upload.

## Plan

The wire shape and its rules are the [epic's](/quest/m1/cache-savings-digest/README.md).

- `blankSaving` and `hitSaving` (`packages/cli/src/cache-savings.ts`) take the new values and write all four fields on every record, so no call site can leave one out: a `skipped-diff` record carries all four null, and a hit carries the digest it was read by, the time it was read as `lookedUpAt`, and `passed` and `finishedAt` null. A unit the cache was never asked about carries a null `lookedUpAt`. Remote hits pass their lookup digest the same way.
- A `ran` record (`packages/cli/src/test.ts`, the task's `close` handler) sets `lookedUpAt` to when its digest missed the local or remote lookup before scheduling (ahead of the scheduling loop, including `--no-local-cache` runs that only look up remotely), `finishedAt` to its batch's close time, and `passed` from the same condition that finishes the unit as `passed`, so `failed` and `cancelled` both log false.
- A `ran` record's digest is the key the cache looked the unit up by, `cacheKey(unit)` (`packages/cli/src/test.ts`): `unit.digest` for most units, but a Cargo crate's own key rather than its selection's shared `unit.digest`, so a ran crate and a later hit on it log the same digest. It is set only for a unit the run looked up locally or remotely (`task.cache` with a local or remote cache active, the handler's `record` without its report check), since `quest test` digests a `cache = false` task without ever caching it. A passing unit also needs what caching its pass needs, no malformed report and `changedSince` returning null, so write the record after that check rather than before it. A failing or cancelled unit keeps its digest.
- Drop the four fields from `Unsent` in `packages/server/test/wire.ts` and add them to the canonical `host-metrics` payload, so `server-skew` checks the merge base's server takes them.
- Update `README.md`'s host-metrics section if it lists what a cache-savings entry holds.

Tests: `quest test` against a fixture repository logs the digest and `passed: true` for a passing unit, `passed: false` with the digest for a failing and for a cancelled one, the looked-up digest for a local hit, null fields for a diff-skipped unit, and a null digest under `--no-cache`, for a `cache = false` task, for a pass with a malformed report, and for a pass whose input was edited while it ran; the logged digest equals the key the pass was cached under, including for each crate of a ran Cargo selection, whose logged digests differ from one another and each equal the digest a later hit on that crate logs; a unit that waits on a prerequisite logs a `lookedUpAt` from before that prerequisite ran, and every unit of a batch logs the batch's `finishedAt`; a logged entry round-trips through `parseHostLogEntry`.

## Required

- [Verify the server takes task digests before the CLI sends them](/quest/m1/cache-savings-digest/rollout.md) - a deployed server that refuses the fields would refuse the whole upload
