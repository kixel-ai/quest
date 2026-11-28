# [M] Rung-escalation A/B test on stalled PRs

## Goal

When a PR stalls in review (no score progress below `9/10` or an unresolved writer/reviewer dispute, as [Score-progress and dispute stall detection](/quest/m0/advise-stop.md) detects), deterministically split PRs between two arms — Arm A steps up `+1` rung on the unified reviewer ladder (up to rung 6, the ceiling: Neon `high` + Astra `high` + Fable `medium`) and re-reviews/arbitrates, while Arm B hands the stalled PR straight back to the maintainer — and record the arm, cohort, starting rung, and escalated rung in posted review runs so `quest usage` and Kixel Quest read out the experiment against one pre-registered primary metric, minimum sample size, and stop date to determine when stepping up review strength unsticks bad decisions cost-effectively.

Non-goals: automatic `quest advise` calls (advisor is manual per [Make quest advise manual](/quest/m0/advise.md)); lowering rungs below a PR's starting rung; escalating past rung 6 (stalls at rung 6 hand back to the maintainer directly and are not enrolled); running an A/B on round numbers (superseded 2026-11-28).

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan` raising the bar + adopting Fable's `quest advise` review on PR #1003):

- Escalation design? ✅ Unified rung ladder (step up `+1` rung on stall, ceiling at rung 6: Neon `high` + Astra `high` + Fable `medium`) + A/B test step-up escalation against handing straight to the maintainer on stall, with one primary metric, minimum enrolled N, and a stop date (starting rung as a secondary cut) (rejected: jumping straight to Neon on every stall; duplicate rung 7; separate automatic `quest advise` trigger A/B; unpowered multi-metric readout across six cells).
- Superseded quests? ✅ Deleted `quest/m0/advise-replay.md` and `quest/m1/advise-trigger.md`; this live A/B plus [Manual post-hoc frontier PR audits](/quest/m0/audit-pr.md) replace them.

Agent's choices, for the implementer to revisit:

- **Enrollment & arm draw:** Draw the arm per PR from a salted hash `sha256("rung-escalation:" + owner/repo + "#" + pr)` so it stays independent of writer A/B arms and stable across heads, sessions, and hosts. Enroll a PR only when it first hits a stall on rungs `0`–`5`; PRs that converge cleanly or stall at the ceiling (rung `6`) never enter either arm.
- **Primary metric, minimum N, & stop date:**
  - **Primary metric:** share of stalled PRs that converge and merge **without** maintainer stall intervention AND without regressing quality (guardrailed by post-hoc 0–10 audit overall score and 7-day escape rate `escaped["7"]`), reported alongside maintainer agreement rate, dispute outcomes, review rounds, and mean cost per merged PR (including rework/fixes).
  - **Minimum sample & stop date:** pool across starting rungs `0`–`5` for the primary readout with a minimum of **100 enrolled stalled PRs per arm** (enough to detect a ~20 percentage-point difference in autonomous resolution rate at 80% power near a 50% baseline; or ~170/arm if tightening to 15pp) OR a **30-day stop date** after enrollment begins — whichever comes first — reporting weekly PR and stall counts per starting rung so thin cells are explicit and starting-rung breakdowns stay a secondary cut.
- **Wire recording:** Record `escalation: { cohort, arm, startingRung, escalatedRung }` on `ReviewRun` using the consolidated `quest/core` schema ([Consolidated calibration wire schemas](/quest/m0/telemetry/calibration-schemas.md)).
- **Arm behavior:**
  - In Arm A, stepping up `+1` rung runs the stronger rung's seats on the stalled head (giving new seats a baseline round and passing any dispute + refutation explicitly for arbitration, never lowering any seat already run). If the escalated rung stalls, hand back to the maintainer with the escalated rung's findings and a `/quest-advise` option.
  - In Arm B, a stall hands straight back to the maintainer with the open findings/dispute and a `/quest-advise` option.

Tests: deterministic per-PR arm draw independent of head/host changes; Arm A steps up `+1` rung on first stall (on rungs 0–5) and hands back if the escalated rung stalls; Arm B hands back immediately on first stall; stalls at rung 6 and clean non-stalling PRs are not enrolled; `quest usage` reports pooled primary-metric readout, sample progress toward 100/arm and 30-day stop, weekly stall counts per rung, and secondary per-starting-rung cuts.

## Waiting

- kixel-ai/kixel.quest: pins the consolidated `quest/core` commit from [Consolidated calibration wire schemas](/quest/m0/telemetry/calibration-schemas.md) and deploys `POST /reviews` storage and readback of `escalation` fields. Check that `kixel-ai/kixel.quest`'s `src/rounds.ts` stores `escalation`.

## Required

- [Consolidated calibration wire schemas](/quest/m0/telemetry/calibration-schemas.md) - adds `escalation` fields to `ReviewRun`
- [Score-progress and dispute stall detection](/quest/m0/advise-stop.md) - detects stalls across sessions/hosts and implements rung step-up

## Related

- [Manual post-hoc frontier PR audits](/quest/m0/audit-pr.md) - supplies 0–10 decision and finding scores for the readout guardrail
- [Decision and maintainer-agreement telemetry](/quest/m0/telemetry/decisions.md) - supplies maintainer agreement rates and dispute outcomes
- [Routing evidence](/quest/m0/routing-evidence/README.md) - tracks experiments and readouts
