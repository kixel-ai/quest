# [M] Score-progress and dispute stall detection with rung step-up

## Goal

Replace the fixed round-3 `next decide` cap in `quest review` with progress- and dispute-based stall detection across sessions and hosts — with no hard cap on review rounds or findings:

- Track each review round's score, findings, rung, `rulesVersion`, and dispositions across sessions and hosts (reading posted runs from Kixel Quest, and persisting per-round scores and rungs locally under `.git/quest/review/` too).
- Sharpen `SCALE` in `src/cli/review.ts` and enforce in the verdict parser that **`>= 9/10` requires zero open `high`/`medium` findings** (any open `high` or `medium` finding caps the valid score at `<= 8`; `9/10` means only `low`/mechanical nits remain, `10/10` lands as-is). Once every gating seat scores at least `9/10`, applying its remaining small recommended nits completes the review without further review rounds or escalation and leaves the PR ready for the normal `/quest-merge` pick and landing checks (never bypassing the maintainer's merge pick). Any refuted finding a `>= 9/10` seat drops closes as `refuted` and is recorded as a dispute outcome.
- Judge stall progress strictly by review score (never by findings count): any seat scoring `>= 9/10` is passing and never triggers a stall (score or dispute). Below `9/10`, declare a stall whenever a gating seat scoring `< 9/10` either:
  1. **No score progress:** fails to improve its score over its previous round on the same seat/model (`score <= previous_score`), OR
  2. **Unresolved dispute:** keeps a finding open that the writer refuted in the prior round.
- On a stall, step the PR up `+1` rung on the unified reviewer ladder (up to rung 6, the ceiling: Neon `high` + Astra `high` + Fable `medium`), **never lowering a PR's rung** mid-PR across heads or reclassifications:
  - The escalated rung's first round establishes a fresh baseline for any seat/model that has no prior score on the PR (so stepping up does not immediately re-stall on missing history).
  - When a stall was triggered by a writer/reviewer dispute, hand the higher rung the disputed finding and the writer's refutation as its explicit arbitration question so it arbitrates the disagreement rather than inventing unrelated nits.
  - Once already escalated (after its baseline round) or already at rung 6 and stalled again, stop and hand the PR back to the maintainer with a `## Waiting` decision offering `/quest-advise` among its options.
- Refuse every unattested `quest review --accept` and every round after a maintainer hand-back: **only** `QUEST_USER_ASKED=1` (`USER_ASKED` in `src/cli/rules.ts`) authorizes `--accept` or clears a maintainer hand-back (no `--rung` or `Design change:` escape hatches).
- Track post-pass nit-fix exposure (diff size of unreviewed nit-fix commits pushed after a `>= 9/10` review, and any `## Caused by` escapes traced to them) and per-seat score calibration/drift (score distribution per seat vs. audit overall score and 7-day escapes) in `quest usage`.

Non-goals: A/B splitting step-up against immediate handback ([Rung-escalation A/B test](/quest/m0/rung-escalation-ab.md)); defining the Neon/Astra/Fable seats on rungs 5–6 ([Add Neon, Astra, and Fable to top review rungs](/quest/m0/review-third-seat.md)); manual `quest advise` ([Make quest advise manual](/quest/m0/advise.md)).

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan` raising the bar + adopting Fable's `quest advise` review on PR #1003 — superseding the earlier 2026-11-28 round-3 stop + auto-advisor plan):

- Stall rule & `>= 9/10` invariant? ✅ No caps on review rounds or findings; judge progress strictly by review score across sessions/hosts (never by findings count) plus unresolved writer/reviewer disputes; enforce in the verdict parser that `>= 9/10` requires zero open `high`/`medium` findings (any open `high`/`medium` caps the score at `<= 8`), and a refuted finding dropped by a `>= 9/10` seat closes as `refuted`; once every gating seat reaches `>= 9/10`, fixing remaining nits completes review and leaves the PR ready for the normal `/quest-merge` pick; below `9/10`, any gating seat with `score <= previous` OR keeping a refuted finding open stalls (rejected: fixed round-3 `next decide` cap; using findings count; allowing open `medium` findings at `>= 9/10`; pure score non-improvement ignoring disputes; stalling only when no seat improved; changing 0–10 to 0–100).
- Escalation on stall? ✅ Step up `+1` rung on the regular reviewer ladder (ceiling at rung 6: Neon `high` + Astra `high` + Fable `medium`, no duplicate rung 7), never lowering a PR's rung mid-PR, instead of automatic `quest advise`; treat the escalated rung's first round as a fresh baseline for new seats, pass disputed findings + refutations explicitly to the higher rung for arbitration, and hand back to the maintainer when already escalated or at rung 6 (rejected: automatic `quest advise` at round 3; jumping straight to Neon on every stall; duplicate rung 7).
- Hand-back and `--accept` enforcement? ✅ Require `QUEST_USER_ASKED=1` attestation for every `--accept` and to clear any maintainer hand-back; remove the advisor-accept bypass and allow no `--rung` or `Design change:` escape hatches (rejected: allowing unattested `--accept` after an advisor verdict; letting `--rung` or `Design change:` comments clear a hand-back).
- Metrics? ✅ Track post-pass nit-fix diff size + escapes and per-seat score calibration/drift in `quest usage`, and tag every run with `rulesVersion`.

Why: in the 2026-11-25–28 audit, 65 of 210 `next decide` stops were bypassed (37 kept reviewing across session/host resets, 28 ran `--accept` with no pick), and fixed round-3 stops cut off legitimately converging PRs (e.g., `4 → 6 → 8`) while letting stalled/disputed PRs grind or get accepted under `afk`.

This decision authorizes the edits needed in `assets/skills/review.md`, `assets/skills/iterate.md`, `assets/skills/merge.md`, and `README.md`.

Agent's choices, for the implementer to revisit:

- **Cross-session state:** Read the PR's posted review runs (`rung`, `disputed`, `rulesVersion`, per-seat scores and findings) from Kixel Quest (via [Usage reviews](/quest/m0/telemetry/usage-reviews.md)) merged with `.git/quest/review/` so session restarts (host changes, base merges, `REVIEW.md` edits, tier rises) never reset the score trajectory, dispute history, or highest rung reached. Persist per-round `score` and `rung` in local `.git/quest/review/` round records as well.
- **Monotonic rung floor:** Compute the PR's effective rung as `max(reviewRungIndex(size, tier), highestRungEverRunOnPr, escalatedRung)`. Never drop to a lower rung on a later head even if its diff shrinks or reclassifies lower.
- **Verdict parser invariant:** In `verdict()` (`src/cli/review.ts`), reject (or fail schema validation and retry) any reviewer reply with `score >= 9` that reports any `high` or `medium` finding, keeping `>= 9/10` strictly reserved for clean heads (`10`) or `low`/nit-only heads (`9`).
- **Escalated rung baseline & dispute arbitration:** When stepping up `+1` rung, any seat/model newly introduced on the higher rung starts with no prior score (its first round is its baseline and can only stall if it keeps an already-disputed finding open or stalls on its next round). When the stall was a dispute, inject the disputed finding and the writer's refutation at the top of the higher rung's prompt as an explicit arbitration question and record which side the higher rung backed.
- **Post-pass exposure & score drift (`quest usage`):** Measure the diff lines of unreviewed nit-fix commits pushed between a `>= 9/10` review and merge, trace any `## Caused by` fixes back to them, and emit per-seat score distributions alongside audit overall scores and 7-day escapes.
- **Enforcement:** Once a PR hits a stall that requires maintainer handback, `quest review` refuses every further round and every `--accept` unless it carries `QUEST_USER_ASKED=1` (`USER_ASKED` in `src/cli/rules.ts`). Keep rung selection (`--rung`) strictly separate from hand-back authorization.

Tests: verdict parser rejects `score >= 9` with any open `high`/`medium` finding; a converging PR (`5 → 7 → 8 → 10`) runs past 3 rounds without stalling; a PR where seat A scores `10 → 10` (or `9` with dropped refutations recorded as `refuted`) while seat B improves `5 → 7` does not stall; a PR whose seats all reach `>= 9` completes review cleanly after fixing remaining nits while still requiring `/quest-merge`; a flat/regressing score below 9 (`7 → 7` or `7 → 6`) stalls across session/host resets; a writer refutation kept open by a seat below 9 stalls immediately as a dispute and passes the dispute + refutation to the escalated rung; new seats on the escalated rung get a baseline first round; stalls at rung 6 or after escalation hand back and refuse further unattested rounds even with `--rung` or a `Design change:` comment; every unattested `--accept` is refused while an attested one passes; `quest usage` reports post-pass nit-fix diff size and per-seat score calibration.

## Waiting

- kixel-ai/kixel.quest: pins the consolidated `quest/core` commit from [Consolidated calibration wire schemas](/quest/m0/telemetry/calibration-schemas.md) and deploys `POST /reviews` storage and readback of `rung`, `disputed`, and `rulesVersion`. Check that `kixel-ai/kixel.quest`'s `src/rounds.ts` stores and returns those fields.

## Required

- [Consolidated calibration wire schemas](/quest/m0/telemetry/calibration-schemas.md) - adds `rung`, `disputed`, and `rulesVersion` to `ReviewRun`
- [Add Neon, Astra, and Fable to top review rungs](/quest/m0/review-third-seat.md) - defines rungs 5–6 with Neon, Astra, and Fable and enforces local rung monotonicity
- [Make quest advise manual](/quest/m0/advise.md) - removes automatic `quest advise` stop wiring
- [Usage reviews](/quest/m0/telemetry/usage-reviews.md) - reads a PR's posted review runs (with scores, rungs, and outcomes) across hosts

## Related

- [Rung-escalation A/B test](/quest/m0/rung-escalation-ab.md) - A/B tests stepping up `+1` rung against immediate maintainer handback on stall
- [Raise the decision bar and delete afk merge](/quest/m0/decision-bar-and-afk.md) - updates `REVIEW.md` and `review.md` for adversarial writers
