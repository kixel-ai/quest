# Review XS and S writer PRs with one seat

Status: Partly superseded

Superseded by:

- [Retire the review courtroom, `quest advise`, and the Neon reviewer](2026-12-24-retire-review-courtroom.md)
- [Seat Opus first in reviews and escalate stalled rounds](2026-12-25-opus-first-reviews.md)
- [Review every writer PR with one seat](2026-12-27-single-seat-writer-reviews.md)

Supersedes:

- [Require two cross-family review seats](2026-12-05-two-cross-family-seats.md)
- [Settle disputed findings in the round that raises them](2026-12-09-round-one-cross-check.md)
- [Route on subscription cost and quota](2026-12-12-subscription-cost-routing.md)

## Record

Amended 2026-12-24 (maintainer, `/quest-plan`): ✅ Single-seat Claude Opus 5.6 reviews non-protected writer `XS`/`S` PRs (dropping `gpt-6.3-astra low`, which yielded 0.04 fixes/PR at an 86.1% refutation rate), while writer `M`–`XL`, all contributor PRs, and all PRs touching protected paths (`.github/workflows/`, `.github/actions/`, `CODEOWNERS`) keep 2 cross-family seats at every size and round; Round 2+ always runs at least one seat on a changed diff and skips only a clean second seat when no new files enter the diff; and Opus's line-cited refutations settle `medium`, non-security Codex findings directly without summoning Neon, keeping Neon for `high`-severity, `Security pass:`, uncited refutations, and advisor triggers (superseding the 2026-12-05 two-seat-everywhere and 2026-12-22 Neon-on-every-dispute rules after post-`#2375` data showed Neon dismissed 96.2% of Opus-refuted Codex findings; rejected: retiring Astra on `M`–`XL` reviews, skipping Neon on `high`-severity disputes, or keeping both rules unchanged).
