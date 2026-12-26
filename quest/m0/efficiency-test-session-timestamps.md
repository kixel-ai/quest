# [XS] Fix flaky session end timestamps in server seed helper and efficiency test

## Goal

Eliminate the flaky failure in `packages/server/test/pages-models.test.ts` (`efficiency splits every day's spend into disjoint buckets that sum to its total`, where `build` returned `5` instead of `208.21`) by fixing `session()` in `packages/server/test/seed.ts` and the test's inserted timestamps so independent test sessions never collapse under `v_sessions` on a 1 ms clock tick.

Non-goals: replacing `v_sessions`'s production Claude resume-collapse logic (tracked separately in [kixel-ai/quest#2658](https://github.com/kixel-ai/quest/issues/2658)).

## Plan

- **Root cause**:
  - `session(fields)` in `packages/server/test/seed.ts` reads `const start = Date.now() - DAY` and sets `end: iso(start + 60_000)` before spreading `...fields`.
  - `packages/server/test/pages-models.test.ts` passes a shared `start = iso(Date.now() - 2 * DAY)` (and zero token counts) across 7 `spent(...)` calls for `efficiency/product` without passing `end`. Each call gets a fresh `Date.now()` for `end`.
  - Whenever `Date.now()` advances by at least 1 ms mid-array, `min(end) != max(end)` across those 7 identical-`start` top-level `claude` rows while all token counts remain `[0, 0, 0, 0]` (non-decreasing), so `v_sessions` (`packages/server/migrations/views/sessions.sql`) collapses all 7 rows into the last one (`efficiency-unmapped`, `cost = 10`, merged `pulls = [1, 2]`, `build_share = 0.5` -> `$5`).
- **Fix**:
  - In `packages/server/test/seed.ts`, derive the default `end` from `fields.start` (when `fields.start` is supplied and `fields.end` is omitted, e.g. `Date.parse(String(fields.start)) + 60_000`) instead of an unrelated fresh `Date.now()`, so seeded sessions have deterministic durations and do not drift across calls.
  - In `packages/server/test/pages-models.test.ts`, give each distinct session in the `efficiency` test its own `start` timestamp (e.g., spaced by seconds within the same UTC day) so the fixture models distinct sessions accurately instead of 7 simultaneous zero-token Claude sessions.
- **Verification**:
  - Verify all `packages/server/test/` suites pass with the updated `seed.ts` default (checking no existing test relied on `end` ignoring `fields.start`).
  - Run `just check` and `just test`.

## Closes

- [#2694](https://github.com/kixel-ai/quest/issues/2694)

## Related

- [kixel-ai/quest#2658](https://github.com/kixel-ai/quest/issues/2658) - production `v_sessions` fix for same-millisecond parallel Claude sessions
