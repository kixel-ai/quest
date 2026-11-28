# [M] Score-progress and dispute stall detection with rung step-up

## Goal

Replace the fixed round-3 `next decide` cap in `quest review` with progress- and dispute-based stall detection across sessions and hosts — with no hard cap on review rounds or findings:

- Track each review round's score, findings, rung, and dispositions across sessions and hosts (reading posted runs from Kixel Quest, and persisting per-round scores and rungs locally under `.git/quest/review/` too).
- Sharpen `SCALE` in `src/cli/review.ts` so `10/10` lands as-is and `9/10` means ready to land after fixing remaining small/mechanical fixes with no design or correctness concerns. Once every gating seat scores at least `9/10`, applying its remaining small recommended fixes/nits completes the review without further review rounds or escalation and leaves the PR ready for the normal `/quest-merge` pick and landing checks (extending `/quest-merge`'s existing suggested-patch exemption cleanly; it never authorizes merging without a pick).
- Judge stall progress strictly by review score (never by findings count): any seat scoring `>= 9/10` is passing and never triggers a stall (score or dispute). Below `9/10`, declare a stall whenever a gating seat scoring `< 9/10` either:
  1. **No score progress:** fails to improve its score over its previous round (`score <= previous_score`), OR
  2. **Unresolved dispute:** keeps a finding open that the writer refuted in the prior round.
- On a stall, step the PR up `+1` rung on the unified reviewer ladder (up to rung 6, the ceiling: Neon `high` + Astra `high` + Fable `medium`), **never lowering a PR's rung** mid-PR across heads or reclassifications. Once already escalated or already at rung 6 and stalled again, stop and hand the PR back to the maintainer with a `## Waiting` decision offering `/quest-advise` among its options.
- Refuse every unattested `quest review --accept` and every round after a maintainer hand-back: **only** `QUEST_USER_ASKED=1` (`USER_ASKED` in `src/cli/rules.ts`) authorizes `--accept` or clears a maintainer hand-back (no `--rung` or `Design change:` escape hatches).

Non-goals: A/B splitting step-up against immediate handback ([Rung-escalation A/B test](/quest/m0/rung-escalation-ab.md)); defining the Neon/Astra/Fable seats on rungs 5–6 ([Add Neon, Astra, and Fable to top review rungs](/quest/m0/review-third-seat.md)); manual `quest advise` ([Make quest advise manual](/quest/m0/advise.md)).

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan` raising the bar — superseding the earlier 2026-11-28 round-3 stop + auto-advisor plan):

- Stall rule? ✅ No caps on review rounds or findings; judge progress strictly by review score across sessions/hosts (never by findings count) plus unresolved writer/reviewer disputes: any seat scoring `>= 9/10` passes (stopping review after fixing any remaining nits once every gating seat reaches `>= 9/10`, ready for the normal `/quest-merge` pick), sharpen `SCALE` anchors so scores don't saturate, and declare a stall whenever any gating seat below `9/10` fails to improve (`score <= previous`) OR keeps a refuted finding open in dispute (rejected: fixed round-3 `next decide` cap; using findings count; pure score non-improvement ignoring disputes; stalling only when no seat improved; changing 0–10 to 0–100).
- Escalation on stall? ✅ Step up `+1` rung on the regular reviewer ladder (ceiling at rung 6: Neon `high` + Astra `high` + Fable `medium`, no duplicate rung 7), never lowering a PR's rung mid-PR, instead of automatic `quest advise`; hand back to the maintainer when already escalated or at rung 6 (rejected: automatic `quest advise` at round 3; jumping straight to Neon on every stall; duplicate rung 7).
- Hand-back and `--accept` enforcement? ✅ Require `QUEST_USER_ASKED=1` attestation for every `--accept` and to clear any maintainer hand-back; remove the advisor-accept bypass and allow no `--rung` or `Design change:` escape hatches (rejected: allowing unattested `--accept` after an advisor verdict; letting `--rung` or `Design change:` comments clear a hand-back).

Why: in the 2026-11-25–28 audit, 65 of 210 `next decide` stops were bypassed (37 kept reviewing across session/host resets, 28 ran `--accept` with no pick), and fixed round-3 stops cut off legitimately converging PRs (e.g., `4 → 6 → 8`) while letting stalled/disputed PRs grind or get accepted under `afk`.

This decision authorizes the edits needed in `assets/skills/review.md`, `assets/skills/iterate.md`, `assets/skills/merge.md`, and `README.md`.

Agent's choices, for the implementer to revisit:

- **Wire fields (`src/core/reviews.ts`):** Add optional `rung` (`0..6`) and `disputed` (`boolean`) fields to `ReviewRun` in a schema-first PR so Kixel Quest pins and stores them before clients send them (tracked in `## Waiting` below).
- **Cross-session state:** Read the PR's posted review runs from Kixel Quest (via [Usage reviews](/quest/m0/telemetry/usage-reviews.md)) merged with `.git/quest/review/` so session restarts (host changes, base merges, `REVIEW.md` edits, tier rises) never reset the score trajectory, dispute history, or highest rung reached. Persist per-round `score` and `rung` in local `.git/quest/review/` round records as well (today local rounds store only `head`, `mergeBase`, and `findings`).
- **Monotonic rung floor:** Compute the PR's effective rung as `max(reviewRungIndex(size, tier), highestRungEverRunOnPr, escalatedRung)`. Never drop to a lower rung on a later head even if its diff shrinks or reclassifies lower.
- **`>= 9/10` nit-fix completion:** When every gating seat on the current rung scores `>= 9` and leaves only small/mechanical fixes (no design or correctness blockers), applying those recommended fixes completes the review cleanly without triggering another stall or escalation cycle, leaving the PR ready for the normal `/quest-merge` pick and landing checks (never bypassing the maintainer's pick). Keep rung selection (`--rung`) strictly separate from hand-back authorization.
- **Multi-seat score progress & disputes:** Judge strictly by review score, never findings count: track per-seat score trajectories across rounds on the same seat/model; any seat scoring `>= 9/10` is passing and never triggers a stall (neither for a flat score nor for keeping a refuted item open). For any gating seat scoring `< 9/10`, either a non-improving score (`score <= prev`) or keeping a writer-refuted finding open (`disposition: "open"`) marks the round as stalled and triggers the stall transition immediately.
- **Enforcement:** Once a PR hits a stall that requires maintainer handback, `quest review` refuses every further round and every `--accept` unless it carries `QUEST_USER_ASKED=1` (`USER_ASKED` in `src/cli/rules.ts`).

Tests: a converging PR (`5 → 7 → 8 → 10`) runs past 3 rounds without stalling; a PR where seat A scores `10 → 10` (or `9` with a kept refutation) while seat B improves `5 → 7` does not stall; a PR whose seats all reach `>= 9` completes review cleanly after fixing remaining nits while still requiring the normal `/quest-merge` pick; a flat/regressing score below 9 (`7 → 7` or `7 → 6`) stalls across session/host resets; a writer refutation kept open by a seat below 9 stalls immediately as a dispute; first stall steps up `+1` rung (never lowering an earlier higher rung, and handing back directly if already at rung 6); a stall after escalation hands back and refuses further unattested rounds even with `--rung` or a `Design change:` comment; every unattested `--accept` is refused while an attested one passes.

## Waiting

- kixel-ai/kixel.quest: pins a `quest/core` commit adding `rung` and `disputed` to `ReviewRun` (`src/core/reviews.ts`) and deploys `POST /reviews` storage and readback of those fields so cross-host monotonic rung floors and stall detection work across hosts. Check that `kixel-ai/kixel.quest`'s `src/rounds.ts` stores `rung` and `disputed`.

## Required

- [Add Neon, Astra, and Fable to top review rungs](/quest/m0/review-third-seat.md) - defines rungs 5–6 with Neon, Astra, and Fable and enforces local rung monotonicity
- [Make quest advise manual](/quest/m0/advise.md) - removes automatic `quest advise` stop wiring
- [Usage reviews](/quest/m0/telemetry/usage-reviews.md) - reads a PR's posted review runs (with scores, rungs, and outcomes) across hosts

## Related

- [Rung-escalation A/B test](/quest/m0/rung-escalation-ab.md) - A/B tests stepping up `+1` rung against immediate maintainer handback on stall
- [Raise the decision bar and delete afk merge](/quest/m0/decision-bar-and-afk.md) - updates `REVIEW.md` and `review.md` for adversarial writers
