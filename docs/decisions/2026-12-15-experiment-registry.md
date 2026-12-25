# Cap XL review effort and declare experiments in one registry

Status: Partly superseded

Superseded by:

- [Remove `quest break`](2026-12-16-remove-quest-break.md)
- [Seat Opus first in reviews and escalate stalled rounds](2026-12-25-opus-first-reviews.md)

Supersedes:

- [Route on subscription cost and quota](2026-12-12-subscription-cost-routing.md)

## Record

Amended 2026-12-15 (maintainer, `/quest-plan`, [kixel-ai/quest#2141](https://github.com/kixel-ai/quest/pull/2141)): ✅ Cap `REVIEWS.XL` Claude effort at `high` (`opus("high")`, leaving `WRITERS` untouched), superseding `#1908`'s `XL` `opus("xhigh")` default after fleet transcript analysis (Dec 14–15, 38h) showed `opus("xhigh")` `/code-review` runs consumed 32% of `/code-review` spend (`$780` of `$2,423`) from 10% of runs (`$5.61` avg, 72.8 calls/run, up to `$21.50` / 52M cache-read tokens). Unify 2-arm and N-arm experiments across writers, reviewers, and breaker (`COHORTS`, `EXPERIMENTS`, `reviewShift`, `breakerPilot`, and new pilots) into one declarative registry in `@kixel-ai/quest-core` with multi-experiment `routing.experiments` recording (superseding the retired `adversarial-breaker/README.md`'s no-wire-field note while preserving byte-identical hashes) and live `#models/experiments` UI panels across all surfaces ([experiments epic](https://github.com/kixel-ai/quest/blob/8ed866030796bb9d2c19425967eb6b4856482dd3/quest/m1/experiments/README.md)), then pilot `claude-ask` (25% across `XS`–`XL`, direct `ask` vs `/code-review`) and `xl-opus-xhigh` (25% on effective `XL`, `opus("xhigh")` vs `opus("high")`) in `m1` (rejected: leaving `opus("xhigh")` on until the framework lands; capping `WRITERS` too; writer-only or 2-arm-only registry; skipping the `xl-opus-xhigh` pilot or restricting `claude-ask` to `XS`–`M`).
