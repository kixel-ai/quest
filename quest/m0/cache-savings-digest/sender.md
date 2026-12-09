# [S] Send each unit's digest and pass flag from quest test

## Goal

On a host with `hostMetrics` on, every unit `quest test` logs under `cache-savings/` carries `digest`, `passed`, `startedAt`, and `finishedAt`, and they reach `cache_savings` through the hourly upload.

## Plan

The wire shape and its rules are the [epic's](/quest/m0/cache-savings-digest/README.md).

- `blankSaving` and `hitSaving` (`packages/cli/src/cache-savings.ts`) take the new values and write all four fields on every record, so no call site can leave one out: a `skipped-diff` record carries all four null, and a hit carries the digest it was read by, the time it was read as `startedAt`, and `passed` and `finishedAt` null. The remote-hit call [the remote cache](/quest/m0/ci/task-cache-remote.md) plans passes its lookup digest the same way.
- A `ran` record (`packages/cli/src/test.ts`, the task's `close` handler) sets `startedAt` and `finishedAt` to the batch's spawn and close times, the instants its `seconds` is already measured between, and `passed` from the same condition that finishes the unit as `passed`, so `failed` and `cancelled` both log false.
- A `ran` record's digest is `unit.digest` only for a unit the cache keys (`cache !== null && task.cache`, the handler's `record` without its report check), since `quest test` digests a `cache = false` task without ever caching it. A passing unit also needs what caching its pass needs, no malformed report and `changedSince` returning null, so write the record after that check rather than before it. A failing or cancelled unit keeps its digest.
- Drop the four fields from `Unsent` in `packages/server/test/wire.ts` and add them to the canonical `host-metrics` payload, so `server-skew` checks the merge base's server takes them.
- Update `README.md`'s host-metrics section if it lists what a cache-savings entry holds.

Tests: `quest test` against a fixture repository logs the digest and `passed: true` for a passing unit, `passed: false` with the digest for a failing and for a cancelled one, the looked-up digest for a local hit, null fields for a diff-skipped unit, and a null digest under `--no-cache`, for a `cache = false` task, for a pass with a malformed report, and for a pass whose input was edited while it ran; the logged digest equals the key the pass was cached under; every unit of a batch logs the batch's `startedAt` and `finishedAt`; a logged entry round-trips through `parseHostLogEntry`.

## Required

- [Verify the server takes task digests before the CLI sends them](/quest/m0/cache-savings-digest/rollout.md) - a deployed server that refuses the fields would refuse the whole upload
