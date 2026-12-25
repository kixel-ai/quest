# Require two cross-family review seats

Status: Superseded

Superseded by:

- [Seat Sol on XL reviews and drop levels XXS and XXL](2026-12-07-sol-xl-reviews.md)
- [Settle disputed findings in the round that raises them](2026-12-09-round-one-cross-check.md)
- [Route on subscription cost and quota](2026-12-12-subscription-cost-routing.md)
- [Add Neon as a backup reviewer](2026-12-13-neon-backup-reviewer.md)
- [Review XS and S writer PRs with one seat](2026-12-24-single-seat-small-reviews.md)
- [Retire the review courtroom, `quest advise`, and the Neon reviewer](2026-12-24-retire-review-courtroom.md)

Supersedes:

- [Rank reviewers, writers, and advisors by review level](2026-11-28-review-levels.md)

## Record

Amended 2026-12-05 (maintainer, `/quest-plan` after the 5-host review and advisor audit; supersedes "never lower rungs" on reviews now that every rung runs two cross-family seats): ✅ Hard-require 2 cross-family review seats (1 Codex + 1 Claude, zero fallback, never mixing Opus+Fable or Sol+Astra, no Neon on reviews) on every level `XXS`–`XXL` (`XXS`: Sol `medium` + Opus `low`; `XS`: Sol `medium` + Opus `medium`; `S`: Sol `high` + Opus `medium`; `M`–`XXL` unchanged) and replace the `REVIEWS` first-model skip with deterministic per-PR `25% -1 / 25% +1 / 50% nominal` rung exploration ([two cross-family seats](https://github.com/kixel-ai/quest/pull/1441)); enforce local checkpoints (any `next decide` hand-back at any round) and `--accept` immediately with `QUEST_USER_ASKED=1` (2-round unlock per authorization on a locked branch, re-locking at Rounds 5, 7, ...); and replace `+1` level step-up arbitration (deleting `quest/m1/rung-escalation-ab.md`) with a Round 2+ anonymized peer cross-check and scoped `Neon -> Fable` tiebreaker (no `Astra`, `high` on `L`–`XXL`, `medium` on `XXS`–`M`, exit 3 outage if neither can run) when seats refute each other, auto-dismissing `medium` non-irreversible findings via same-upload `"refuted"` outcomes while handing `high`, irreversible-loss, and `redesign` flags back to the maintainer under a locked checkpoint ([Round 2+ cross-check and tiebreaker](https://github.com/kixel-ai/quest/pull/1499)) (rejected: keeping `XXS`–`S` or `XXS`–`XS` at 1 seat; seating Sonnet `high`; Round-1 cross-check; Astra on tiebreaker; leaving disputes open without outage; keeping `+1` level step-up and `rung-escalation-ab.md`).
