# [S] Emit interactive role for ad-hoc CLI sessions

## Goal

Ad-hoc sessions with no quest skill, inherited role, planning branch, `quest/` branch, or owned PR record role `interactive` from `packages/cli` (keeping PR-less `quest/` branches as `implementing`), removing `interactive` from `Unemitted` in `packages/server/test/wire.ts`.

## Plan

Decided 2026-12-17 (maintainer, `/quest-import` for [#2166](https://github.com/kixel-ai/quest/issues/2166)):

- ✅ Plan `[S]` expand-before-contract (`interactive` role; PR-less `quest/` branches stay `implementing`) (rejected: `interactive` until PR opens, Close).

Implementation guidance:

- **CLI role classification (`packages/cli/src/records.ts`):** update `roleOf` so sessions with no pinned/reviewing role, no role-bearing skill, no non-coordinating inherited parent role, no planning branch (`quest-plan/`, `quest-recurring/`, `quest-import/`), no `quest/` branch, no owned PR, and no child-owned PRs (`pullsOf(s).via !== "children"`) return `"interactive"` instead of falling back to `"implementing"`. Preserve `"implementing"` for PR-less `quest/` branches and pre-PR sessions that open/claim a PR, `"iterating"` for post-PR sessions on an owned PR, `"coordinating"` when `pullsOf(s).via === "children"`, and explicit skill/inherited roles.
- **Wire contract (`packages/server/test/wire.ts`):** remove `"records.role=interactive"` from `Unemitted.records` and `"decisions.actor.role=interactive"` from `Unemitted.decisions`, add `interactive: null` to `ROLES`, and verify `server-skew` passes.
- **Tests (`test/records.test.ts`, `test/decisions.test.ts`):** cover an ad-hoc investigation/ops session recording `interactive`, a hand-started writer on a `quest/` branch (with or without a PR yet) recording `implementing`/`iterating`, a delegated subagent/reviewer keeping its inherited or pinned role, a coordinator with child PRs recording `coordinating`, and older records remaining valid.

## Required

- [Verify interactive role deploy on kixel.quest](/quest/m1/telemetry/interactive-role-rollout.md) - ensures live server accepts `interactive` before CLI emits it

## Closes

- [#2166](https://github.com/kixel-ai/quest/issues/2166)

## Related

- [Resolve unrouted quest-branch session sizes in ClickHouse views](/quest/m1/telemetry/session-quest-size-views.md) - resolves sizes for hand-started quest-branch writers
