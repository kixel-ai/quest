# [S] Block waiting quests from quest unblocked and quest start

## Goal

`quest unblocked` excludes quests with a `## Waiting` section on the quest or any ancestor epic, and `quest start` refuses to claim any such quest (`exit 3`, listing its waits) unless `--cleared` is passed and every `## Waiting` item on the quest and its ancestors is an outside-party wait (zero `Maintainer` waits).

Non-goals: changing how `quest waiting` ranks or lists waiting quests, changing `blockers()` / `kixel.quest`'s web index readiness state, or weakening `## Required` / `## Parked` / `## Scheduled` checks.

## Plan

Decided 2026-12-06 (maintainer, `/quest-plan`):

- **Waiting enforcement.** ✅ Exclude quests with `## Waiting` from `quest unblocked` and refuse them in `quest start` with exit 3, adding `--cleared` for outside-only waits so an agent that verified an outside wait cleared can claim the quest without a separate PR to strip `## Waiting` on `main`, while any `Maintainer` wait (decision, action, PC, or prose) always refuses until resolved on `main` (rejected: hard-blocking `## Waiting` with no override; keeping waiting quests in `quest unblocked --json` behind a `waiting: true` flag).

Implementation notes:

- In `packages/core/src/core/unblocked.ts`, keep `ready()` and `waiting()`'s `ready` boolean unchanged (no `Required`, `Parked`, or future `Scheduled` blocker remains, so clearing `## Waiting` lets the quest start), and exclude any quest where `[doc, ...ancestors(docs, doc.path)]` has `## Waiting` from `unblocked()`.
- Leave `blockers()` in `packages/core/src/core/ready.ts` untouched (the web index in `packages/web/src/tree.ts` uses it for tree readiness). Add a dedicated waiting helper checking `[doc, ...ancestors(docs, doc.path)]` and use it in both `quest start` (`packages/cli/src/main.ts`, refusing with `exit 3` unless `--cleared` is passed and every wait is `!onMaintainer(wait)` with `blockers()` empty) and `explain` for `quest unblocked <path>` (`packages/cli/src/main.ts`), so `quest unblocked <path>` never reports a self- or ancestor-waiting quest as ready.
- Delete the now-unreachable `Maintainer:`-decision size bump and A/B arm exclusion in `packages/cli/src/models.ts` (`rankedSize` / `questWriters`), its `--help` text in `packages/cli/src/main.ts`, the obsolete next-size routing claims in `README.md`, and the obsolete assertions in `test/cli.test.ts`; add tests covering `unblocked` exclusion and `unblocked <path>` explanation (self and ancestor epic) plus `quest start` / `quest start --cleared` refusals and allowance.
- Document the verified outside-only `--cleared` start path in `README.md` (`--help` parity), `assets/AGENTS.md` (`## Execution`), `assets/skills/start.md`, and `assets/skills/run.md`.
