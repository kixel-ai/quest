# [M] Level-escalation A/B test on stalled PRs

## Goal

When a PR stalls in review (no score progress below `9/10` or an unresolved writer/reviewer dispute, as [Score-progress and dispute stall detection](/quest/m0/advise-stop.md) detects), deterministically split PRs between two arms — Arm A steps up `+1` level on the review ladder (up to `XXL`, the ceiling: Astra `xhigh` + Fable `high` + Neon `high`) and re-reviews/arbitrates, while Arm B hands the stalled PR straight back to the maintainer — and record the arm, cohort, starting level, and escalated level in posted review runs so `quest usage` and Kixel Quest read out the experiment against one pre-registered primary metric, minimum sample size, and stop date to determine when stepping up review strength unsticks bad decisions cost-effectively.

Non-goals: automatic `quest advise` calls (the advisor is manual); lowering levels below a PR's starting level; escalating past `XXL` (stalls at `XXL` hand back to the maintainer directly and are not enrolled); running an A/B on round numbers (superseded 2026-11-28).

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan` raising the bar + adopting Fable's `quest advise` review on PR #1003):

- Escalation design? ✅ Unified review ladder (step up one step on stall, to a ceiling) + A/B test step-up escalation against handing straight to the maintainer on stall, with one primary metric, minimum enrolled N, and a stop date (starting level as a secondary cut) (rejected: jumping straight to Neon on every stall; duplicate rung 7; separate automatic `quest advise` trigger A/B; unpowered multi-metric readout across six cells).

Decided 2026-11-28 (maintainer, `/quest-run`), replacing the 7-rung ladder above:

- Levels? ✅ A PR's review level is its size (`XS`..`XL`), one step down for low risk, one up for high risk, and one up for a stall, at most `XXL`, so Arm A steps `+1` level and the ceiling is `XXL` (Astra `xhigh` + Fable `high` + Neon `high`) (rejected: the 0–6 `(size + risk)` rung numbering). Wire fields follow [kixel-ai/quest#1006](https://github.com/kixel-ai/quest/pull/1006): `escalation.startingLevel`/`escalatedLevel`.
- Stalls step up once, then ask? ✅ Arm A steps up one level on the first stall; a stall after that step, or any stall at `XXL`, hands back to the maintainer with `/quest-advice` offered. Climbing further waits until this A/B shows stepping up pays (rejected: stepping up on every stall until `XXL`).

Agent's choices, for the implementer to revisit:

- **Enrollment & arm draw:** Draw the arm per PR from a salted hash `sha256("level-escalation:" + owner/repo + "#" + pr)` so it stays independent of writer A/B arms and stable across heads, sessions, and hosts. Enroll a PR only when it first hits a stall on levels `XXS`–`XL`; PRs that converge cleanly or stall at the ceiling (`XXL`) never enter either arm.
- **Primary metric, minimum N, & stop date:**
  - **Primary metric:** share of stalled PRs that converge and merge **without** maintainer stall intervention AND without regressing quality (guardrailed by the 7-day escape rate `escaped["7"]`), reported alongside maintainer agreement rate, dispute outcomes, review rounds, and mean cost per merged PR (including rework/fixes).
  - **Minimum sample & stop date:** pool across starting levels `XXS`–`XL` for the primary readout with a minimum of **100 enrolled stalled PRs per arm** (enough to detect a ~20 percentage-point difference in autonomous resolution rate at 80% power near a 50% baseline; or ~170/arm if tightening to 15pp) OR a **30-day stop date** after enrollment begins — whichever comes first — reporting weekly PR and stall counts per starting level so thin cells are explicit and starting-level breakdowns stay a secondary cut.
- **Wire recording:** Record `escalation: { cohort, arm, startingLevel, escalatedLevel }` on `ReviewRun` using the consolidated `quest/core` schema ([kixel-ai/quest#1006](https://github.com/kixel-ai/quest/pull/1006)).
- **Arm behavior:**
  - In Arm A, stepping up `+1` level runs the stronger level's seats on the stalled head (giving new seats a baseline round and passing any dispute + refutation explicitly for arbitration, never lowering any seat already run, as [stall detection](/quest/m0/advise-stop.md)'s level floor keeps a carried-over model at the higher of its two efforts). If the escalated level stalls, hand back to the maintainer with the escalated level's findings and a `/quest-advice` option.
  - In Arm B, a stall hands straight back to the maintainer with the open findings/dispute and a `/quest-advice` option.

Tests: deterministic per-PR arm draw independent of head/host changes; Arm A steps up `+1` level on first stall (on levels `XXS`–`XL`) and hands back if the escalated level stalls; Arm B hands back immediately on first stall; stalls at `XXL` and clean non-stalling PRs are not enrolled; `quest usage` reports pooled primary-metric readout, sample progress toward 100/arm and 30-day stop, weekly stall counts per level, and secondary per-starting-level cuts.

## Waiting

- kixel.quest: Before enabling the sender, verify with a `quest login` token that the deployed Worker accepts the `escalation` fields on a `POST /reviews` run and reads them back. The support is deployed: the [deploy run](https://github.com/kixel-ai/quest/actions/runs/46542164536) from public `main` at `8fea777a0a85ee9e702162d7f85e708ce0cc7985` made Worker version `beb49741-6525-47f4-8643-bd97586daa62` serve at 2026-12-01 00:07:47Z, and at that commit `parseReviews` takes `escalation` and `packages/web/src/rounds.ts` keeps it in the run's record. The readback waits for [Usage reviews](/quest/m0/telemetry/usage-reviews.md)' read of posted runs.

## Required

- [Score-progress and dispute stall detection](/quest/m0/advise-stop.md) - detects stalls across sessions/hosts and implements level step-up

## Related

- [Dispute ruling telemetry](/quest/m0/telemetry/dispute-rulings.md) - supplies dispute outcomes per reviewer seat; `quest usage` already reports maintainer agreement rates
- [Routing evidence](/quest/m0/routing-evidence/README.md) - tracks experiments and readouts
