# [S] Block waiting quests from quest unblocked and quest start

## Goal

`quest unblocked` excludes quests with a `## Waiting` section, and `quest start` refuses to claim any quest with `## Waiting` (`exit 3`, listing its waits) unless `--cleared` is passed on a quest whose `## Waiting` contains only outside-party waits (zero `Maintainer` waits).

Non-goals: changing how `quest waiting` ranks or lists waiting quests, or weakening `## Required` / `## Parked` / `## Scheduled` checks.

## Plan

Decided 2026-12-06 (maintainer, `/quest-plan`):

- **Waiting enforcement.** ✅ Exclude quests with `## Waiting` from `quest unblocked` and refuse them in `quest start` with exit 3, adding `--cleared` for outside-only waits so an agent that verified an outside wait cleared can claim the quest without a separate PR to strip `## Waiting` on `main`, while any `Maintainer` wait (decision, action, PC, or prose) always refuses until resolved on `main` (rejected: hard-blocking `## Waiting` with no override; keeping waiting quests in `quest unblocked --json` behind a `waiting: true` flag).

Implementation notes:

- In `packages/core/src/core/ready.ts` and `packages/core/src/core/unblocked.ts`, keep `waiting()`'s `ready` boolean accurate (meaning no `Required`, `Parked`, or future `Scheduled` blocker remains, so clearing `## Waiting` lets the quest start), while excluding any doc with `has(doc, WAITING)` from `unblocked()`'s returned ranking.
- In `packages/cli/src/main.ts` (`quest start`) and `packages/core/src/core/ready.ts` (`explain` / `blockers`), report `## Waiting` entries when refusing a waiting quest (`exit 3`). With `--cleared`, allow `quest start` only when every `## Waiting` item is an outside wait (`!onMaintainer(wait)`); still refuse if any `Maintainer` wait remains or if `## Required` / `## Parked` / `## Scheduled` blocks it.
- Update `test/cli.test.ts` (tests that previously verified `rankedSize` via `quest unblocked --json` on a waiting quest should test `rankedSize` directly or via `quest models`/unit tests, and add coverage for excluding waiting quests from `unblocked` and `quest start` / `quest start --cleared`).
- Update `README.md` `--help` examples and `assets/skills/start.md` / `assets/skills/run.md` to document `--cleared` where appropriate.
