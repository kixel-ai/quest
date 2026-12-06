# [S] Clear re-enabled or unmerged flaky-disable records in land watch

## Goal

Clear a disabled flaky test's stale disable record in `flaky.json` once its disable cycle ends (fixed and re-enabled on `base`, or its disable PR closed unmerged), so a test that flakes again later is tracked and auto-disabled from zero rather than permanently stuck.

Non-goals: changing `FLAKY_VERDICTS` or `stable`-branch gating (handled separately in [spike-stable-release-plz](/quest/m0/ci/spike-stable-release-plz.md) and [red-suites](/quest/m0/ci/red-suites.md)).

## Plan

Culprit PR: [kixel-ai/quest#406](https://github.com/kixel-ai/quest/pull/406) (`packages/cli/src/land-watch-flaky.ts` added `test.disable`, which `writeKnownFlaky` and `recordFlaky` filter out and nothing ever clears).

Decided 2026-12-06 (maintainer, `/quest-import`):

- **Goal:** ✅ Clear stale disable records in `flaky.json` once a test's disable cycle ends so future flakes count from zero (rejected: drop).
- **Reset trigger:** ✅ Clear (remove `disable` and reset `verdicts` and `quest`) when either: (1) `disable.quest` no longer exists on `base` after having landed in `disable.base.sha..base` (pure local git history check, working retroactively for tests already disabled before this fix such as [kixel-ai/quest#1452](https://github.com/kixel-ai/quest/pull/1452)), or (2) `disable.number` is closed unmerged on GitHub (rejected: git-history-only, which leaves a closed-unmerged disable PR permanently stuck in `flaky.json`).

Implementation guidance:

- While a disable PR is still open or queued (before `disable.quest` appears on `base`), keep the `disable` entry intact so duplicate disable PRs are never opened.
- Once `disable.quest` is gone from `base` and git history from `disable.base.sha..base` shows `disable.quest` was previously added (so the disable PR landed and a fix PR later deleted the follow-up quest), drop the stale entry (or clear `disable`, `quest`, and `verdicts`) before `writeKnownFlaky` / `recordFlaky` evaluate known tests.
- When `disable.quest` is absent from both `base` and `disable.base.sha..base` and `disable.number` is set (with `disable.done` recorded so `openDisable` finished queuing/opening it), check the PR state on GitHub in `land-watch-fix.ts` and clear the record if the PR closed unmerged (leave it alone while open, and don't fail the whole watch pass on a transient read error).
- Tests: unit/integration coverage in `test/land-watch.test.ts` (and/or `land-watch-flaky` tests) for (a) an open/queued disable PR not clearing prematurely, (b) a landed disable whose follow-up quest is still on `base` staying disabled, (c) a landed disable whose follow-up quest was later deleted from `base` resetting and auto-disabling again after `FLAKY_VERDICTS` new flakes, and (d) a disable PR closed unmerged resetting so subsequent flakes can disable the test again.

## Closes

- [#1455](https://github.com/kixel-ai/quest/issues/1455)
