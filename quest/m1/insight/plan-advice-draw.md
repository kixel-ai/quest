# [S] Send each writing session's plan-advice draw on its routing

## Goal

`quest` records whether a quest drew pre-start `quest advise --quest` on the routing of the writing sessions it routes, as `Routing.planAdvice` (true advised, false its control, absent outside the plan-advice A/B), so the Models tab's plan-advice arms in `ui_writer_pulls` fill from recorded draws instead of staying empty.

Non-goals: changing the draw itself (`preStartAdvice` in `packages/cli/src/models.ts`), the server parser, or the dashboard views, which [kixel-ai/quest#1879](https://github.com/kixel-ai/quest/pull/1879) landed.

## Plan

Decided 2026-12-13 (maintainer, [kixel-ai/quest#1879](https://github.com/kixel-ai/quest/pull/1879#issuecomment-7676563766)): ✅ record the draw on the session's routing the same way writer arm and cohort are sent, server first (rejected: recomputing the hash in SQL; dropping plan-advice from the dashboard).

- Make the draw tri-state where it is computed: eligible (`code` role at a size with a share) and drawn, eligible and not drawn, or ineligible, so a control is never inferred from an ineligible quest.
- Carry it wherever routing is written for a start: `quest agent start --quest`'s `Routed`, and a `--plan-advice <advised|control>` option on `quest records route` (and its Codex trusted hook) that `/quest-run` and `/quest-start` pass beside `--arm`/`--cohort` from `quest unblocked --json`'s entry.
- Omit the field outside the A/B rather than sending `null`, which the parser refuses.
- Strip `routing.planAdvice` in `legacy()` (`packages/cli/src/send.ts`) for hosts that post to the `kixel.quest` Worker, whose `parseRouting` copy refuses unknown keys until it is redeployed.
- Remove `planAdvice` from `Unsent` in `packages/server/test/wire.ts`, fill it in the canonical records payload, and verify `server-skew` passes.

Tests: a routed start's saved routing carries the draw for an advised, a control, and an ineligible quest, and `quest records flush` posts it.

## Required

- [Verify server accepts the routing's plan-advice draw before the CLI sends it](/quest/m1/insight/plan-advice-draw-rollout.md) - the deployed server must accept `planAdvice` before any sender posts it
