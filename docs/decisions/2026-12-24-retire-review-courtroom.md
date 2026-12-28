# Retire the review courtroom, `quest advise`, and the Neon reviewer

Status: Partly superseded

Superseded by:

- [Ban Codex/Astra from advice routing and restore the advice ladder](2026-12-26-ban-astra-advice.md)
- [Restore two-seat reviews from M and back them up with Neon](2026-12-27-restore-two-seats-and-neon.md)

Supersedes:

- [Add `quest advise` and trial writer advisors](2026-11-26-advise-and-advisor-ab.md)
- [Raise the decision, merge, and review bar](2026-11-28-decision-and-review-bar.md)
- [Require two cross-family review seats](2026-12-05-two-cross-family-seats.md)
- [Trial, expand, then remove pre-start advice](2026-12-09-pre-start-advice.md)
- [Settle disputed findings in the round that raises them](2026-12-09-round-one-cross-check.md)
- [Reorder advice, then retire Fable from it](2026-12-11-advice-ladder.md)
- [Route on subscription cost and quota](2026-12-12-subscription-cost-routing.md)
- [Add Neon as a backup reviewer](2026-12-13-neon-backup-reviewer.md)
- [Write all code on Claude Opus 5.6 first](2026-12-21-opus-5-6-writers.md)
- [Review XS and S writer PRs with one seat](2026-12-24-single-seat-small-reviews.md)

## Record

Amended 2026-12-24 (maintainer, `/quest-plan` CLI deletion diet): ✅ Retire the entire review courtroom (anonymous cross-seat judging, Neon tiebreaker, stall/third-failure auto-advisors, branch-locking checkpoints, `recoverDecisions`, `quest advise`, and `/quest-advice`, tracked in drop-review-courtroom-and-advise.md) and drop `agy`/Neon as a headless review harness and 3rd backup seat in `REVIEWS` (tracked in drop-agy-review-harness.md), superseding the 2026-12-13 Neon backup-seat rule and the tiebreaker half of the 2026-12-24 review-precision amendment above while keeping single-seat `XS`/`S` Opus and Round 2+ second-seat skipping (review-precision-and-tiebreaker.md). With Claude Opus + Codex Astra as the two headless reviewers, a single-provider usage limit cleanly reports an outage on 2-seat PRs until quota resets while single-seat `XS`/`S` writer PRs continue falling back from Opus to Astra (rejected: keeping standalone `quest advise` or `/quest-advice`; keeping `agy` as a 3rd backup seat; degrading writer `M`–`XL` PRs to 1 seat on quota limits).
