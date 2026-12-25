# [L] Blow up review courtroom, tiebreaker, checkpoint locks, and quest advise

## Goal

Cut ~6,400 LoC and eliminate `$2.3k`/week in tiebreaker/advisor churn by removing anonymous cross-seat judging, the 3rd-model tiebreaker, stall and third-failure auto-advisors, branch-locking review checkpoints, ClickHouse decision recovery (`recoverDecisions` / `--release-missing-upload`), the `quest advise` CLI command, and the `/quest-advice` skill — leaving a clean 1- or 2-seat read-only `quest review` with `--responses`, `--accept`, and GitHub commit-status attestation.

Non-goals: weakening contributor `Security pass:` isolation or dual-seat review on contributor and protected-path PRs, breaking `server-skew` on historical `review_runs` / `disputes` rows in ClickHouse, or changing single-seat `XS`/`S` seating (owned by [review-precision-and-tiebreaker.md](/quest/m0/review-precision-and-tiebreaker.md)).

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan` CLI deletion diet, retiring `quest/m1/tiebreaker-v3-audit.md` and superseding the tiebreaker half of [review-precision-and-tiebreaker.md](/quest/m0/review-precision-and-tiebreaker.md) after live telemetry showed the Neon tiebreaker sided with Opus 96.2% of the time at `$2.3k`/wk and `mistake-audit.md` found 15 of 18 escaped reviewer-caught defects were dismissed by the tiebreaker): ✅ blow up the entire review courtroom (anonymous cross-judging, tiebreaker, stall/3rd-fail advisor, branch-locking checkpoints, and `recoverDecisions`) AND retire `quest advise` and `/quest-advice` together (rejected: keeping standalone `quest advise`; rewriting `/quest-advice` as a prompt-only subagent skill; keeping the courtroom under narrowed tiebreaker rules).

Implementation:

- **Delete courtroom, advisor, and checkpoint modules**:
  - Delete `packages/cli/src/review/tiebreak.ts`, `arbitrate.ts`, `advise.ts`, `ask.ts`, and `progress.ts` plus `registerAdvise` in `packages/cli/src/commands/review.ts` and `ADVICE` / `TIEBREAKER` in `packages/cli/src/review/models.ts` (keep `WRITERS` and `REVIEWS`; keep `Role: advice` quests routing to the top `WRITERS` or `opus` model without a separate `ADVICE` ladder if any `## Role: advice` quests remain in `quest/`).
  - Remove anonymous cross-seat judging (`Judged`/`Judgment`/`disputes`) from `packages/cli/src/review/seats.ts`, remove branch-locking checkpoint recovery (`CHECKPOINT`, `unlock`, `QUEST_AFK_UNLOCK=1`, `next decide`, `next revise`) from `packages/cli/src/review/review.ts` and `state.ts`, and remove `recoverDecisions` and `--release-missing-upload` from `packages/cli/src/review/record.ts` and `commands/review.ts`. Keep `QUEST_USER_ASKED=1` for explicit `--accept <reason>` attestation, and retain a minimal ~20-line cross-host max-level query (reading the highest posted `level` for the PR from `review_runs` via `reviewQuery`) so a second host cannot downgrade an `M`+ PR to a lower review level after `progress.ts` is deleted.
  - Simplification of `quest review` and PR decision routing: run the level's 1 or 2 seats independently, print open findings, let the author fix or refute with `--responses`, and let a maintainer settle remaining disagreements or `--accept <reason>`. Without `quest advise`, route ALL unsettled PR decisions directly to `ask_human` in `packages/cli/src/pr/next.ts`:
    - Every `Maintainer:` item in PR `## Waiting` (`:426-433`, decisions and actions alike) routes to `ask_human` (removing the `dispatch_iterate` branch for `maintainer_decision` and `reserved_decision`).
    - Unsettled reviewer-flagged decisions (`:481-497`, `status.decisions === "pending"` with a populated `## Review` and no settling `Maintainer:` entry in `## Decisions`, dropping `"Advisor"` as a settler) also route to `ask_human: decisions_pending` instead of `dispatch_iterate` (keeping `dispatch_review` when `## Review` is missing or empty, and updating `packages/cli/test/next.test.ts:281-289`).
    - Remove `quest advise` recommendations from `packages/cli/src/review/report.ts` and `packages/cli/src/pr/hold.ts` (`:443`).
  - Keep `packages/core/src/reviews.ts` wire parsers compatible with existing server ingestion (`server-skew` green; new CLI posts simply omit disputes/checkpoint/advisor fields where optional or send empty arrays as the wire requires).
- **Retire `/quest-advice` skill & update shipped prose (explicitly authorized by this quest)**:
  - Delete `packages/cli/assets/skills/advice.md`, remove `advice` from `packages/cli/src/quest/skills.ts` and `packages/cli/src/quest/setup.ts`, have `quest init` remove stale `.claude/skills/quest-advice/` and `.agents/skills/quest-advice/` stubs when upgrading a repo, and remove `/quest-advice`, `quest advise`, tiebreaker, and review-lock references from `packages/cli/assets/AGENTS.md` (`:98`, `:137`), `packages/cli/assets/REVIEW.md`, `packages/cli/assets/skills/*.md`, `docs/review.md`, `docs/routing.md`, `docs/pull-requests.md`, `docs/agents.md`, and `README.md`.
- **Tests**:
  - Delete `review-tiebreak.test.ts`, `review-tiebreak-2.test.ts`, `review-tiebreak-3.test.ts`, `advise.test.ts`, and `review-progress.test.ts`; trim checkpoint/dispute/recoverDecisions assertions from `review.test.ts`, `review-rounds*.test.ts`, `review-accept.test.ts`, `review-retry.test.ts`, and `skills.test.ts`.
  - Verification: `just check`, `just test`, and `server-skew` pass.

## Related

- [Cut XS/S dual-seat review waste and skip clean second seat on Round 2+](/quest/m0/review-precision-and-tiebreaker.md) - sibling review-seating simplification
- [Drop headless agy review harness, scratch-git exporter, and Seatbelt sandbox](/quest/m1/slim-quest/drop-agy-review-harness.md) - removes `agy` from `quest review`
- [kixel-ai/dotfiles#1447](https://github.com/kixel-ai/dotfiles/issues/1447) - downstream cleanup of `/quest-advice` in `t3_alerts.py` and `flake.nix`
