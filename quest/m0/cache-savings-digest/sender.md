# [S] Send each unit's digest and pass flag from quest test

## Goal

On a host with `hostMetrics` on, every unit `quest test` logs under `cache-savings/` carries `digest` and `passed`, and they reach `cache_savings` through the hourly upload.

## Plan

The wire shape and its rules are the [epic's](/quest/m0/cache-savings-digest/README.md).

- `blankSaving` and `hitSaving` (`packages/cli/src/cache-savings.ts`) take the unit's digest and write both fields on every record, so no call site can leave one out: `skipped-diff` records carry `digest: null, passed: null`, and a hit carries the digest it was looked up by and `passed: null`.
- A `ran` record (`packages/cli/src/test.ts`, the task's `close` handler) sets `passed` from the same condition that finishes the unit as `passed`, so `failed` and `cancelled` both log false. Its digest is `unit.digest`, or null when `changedSince` finds its inputs changed while it ran; that check runs today only for a pass about to be cached, so the record is written after it rather than before.
- Drop `digest` and `passed` from `Unsent` in `packages/server/test/wire.ts` and add them to the canonical `host-metrics` payload, so `server-skew` checks the merge base's server takes them.
- Update `README.md`'s host-metrics section if it lists what a cache-savings entry holds.

Tests: `quest test` against a fixture repository logs the digest and `passed: true` for a passing unit, `passed: false` for a failing and for a cancelled one, the looked-up digest for a local hit, null fields for a diff-skipped unit, a null digest under `--no-cache`, and a null digest for a pass whose input was edited while it ran; the logged digest equals the key the pass was cached under; a logged entry round-trips through `parseHostLogEntry`.

## Required

- [Verify the server takes task digests before the CLI sends them](/quest/m0/cache-savings-digest/rollout.md) - a deployed server that refuses the fields would refuse the whole upload
