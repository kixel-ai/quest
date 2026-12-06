# [M] Second-seat ablation on levels M and L

## Goal

On review levels `M` and `L` (`S high`, `M medium`, `L low`; `M high`, `L medium`, `XL low`), half of PRs run Sol alone instead of Sol plus the Opus second seat, drawn per PR so every head of a PR stays in one arm. `quest usage` reports each arm's 7-day escapes, first-round findings, the findings only Opus raised, and review cost, so a readout can decide whether the second seat, and the high risk tier that buys it, earns its cost.

Non-goals: levels `XXS`–`S` and `XL`–`XXL`, whose seat counts (all 2 cross-family seats, per [two cross-family seats](https://github.com/kixel-ai/quest/pull/1441)) stay as they are; writer arms.

## Plan

Parked 2026-11-28 (maintainer, `/quest-plan` raising the bar: "Never lower rungs"; superseded 2026-12-05 by [two cross-family seats](https://github.com/kixel-ai/quest/pull/1441), which hard-requires 2 cross-family seats on every level `XXS`–`XXL` and remains parked unless the maintainer reopens 1-seat testing): ✅ park this ablation until maintainer agreement data justify testing 1-seat levels `M`–`L` (rejected: keeping it active in m0 while raising the bar).

Decided 2026-11-28 (maintainer, `/quest-plan` of the agent audit's follow-ups):

- Risk tier? ✅ Keep the model-classified tier and let this ablation decide what its extra seat buys (rejected: a size-only ladder now, keeping path-held high and low auto-land; keeping it with no test). The audit found tier adds no escape signal once size is known: a likelihood-ratio test of size plus tier against size alone gave 10.4 on 9 degrees of freedom (p about 0.3), over the 775 sized and tiered PRs merged 2026-11-09 to 11-21 and at least 7 days old. Within S and M, high-tier PRs escaped about 1.6 times as often as medium ones, which was not significant. At L there was no gap.
- Start and scope? ✅ Start as soon as it ships, on every level `M` and `L` head, path-held high included (rejected: skipping path-held high heads; waiting for the 2026-12-04 advisor readout).
- Metric? ✅ 7-day escapes decide. Use `quest usage`'s `escaped` result once the full window has passed, including eligible open fixes. First-round findings and cost go beside them (rejected: the first-round findings threshold of 0.25 per PR, for this arm only). Detection lag measured by the audit: median 6 days, 75th percentile 25 days, so an unwindowed count undercounts recent PRs. [Measurement rules](/quest/m0/insight/routing-view.md#plan)

Agent's choices, for the implementer to revisit:

- Draw the arm from a hash of the experiment's name, the repository, and the PR number, such as sha256(`second-seat:<owner/repo>#<n>`), so experiments running at once draw independently, enrolling the PR at its first run on level `M` or `L` and counting it in that arm through the readout, whatever its later heads' levels, so a tier the second seat raised does not drop the PR the seat affected. Later heads still get their own level's seats.
- Record the arm where `quest review` records the review today (the `## Review` record or its successor post under the [telemetry epic](/quest/m0/telemetry/README.md)), so `quest usage` and Kixel Quest read it without a guess.
- Count a finding as only Opus's when no Sol finding on the same head sits in the same file within 10 lines. The frozen reviewer readout used the same rule (15 of 15 sampled matches described the same defect). [Frozen reviewer readout](/quest/m1/model-check.md#frozen-reviewer-readout)
- Sample: at the audit's base rate of roughly 15% escapes on levels `M`–`L`, detecting a 5-point rise needs about 900 PRs per arm, about four weeks at the 2026-11-14 to 11-28 rate of about 445 level `M`–`L` PRs a week. Read out then, and put the decision to the maintainer with the tally: keep the seat, drop it from `M`, or drop it from both. Then end the draw.

Audit baseline for the second seat, by PR size, 2026-11-01 to 11-28: Opus high as second seat found 2.2 first-round findings per PR at M for $4.03 a PR, beside Sol 6.2 high's 2.6 for $1.41 as the pick; at L Opus high found 3.7 for $5.19, beside Sol 6.2 xhigh's 3.8 for $2.84. A quarter of Opus's findings were refuted, against 15-18% of Sol 6.2's.

Tests: the draw is stable across heads and tier changes; an arm-B head on level `M` or `L` runs one seat and `--accept` needs only it; `quest usage` reports each arm's escapes within 7 days, an open fix included, and leaves out PRs merged less than 7 days ago; a PR raised from level `L` to `XL` stays in its arm.

## Parked

- until maintainer agreement data justify testing 1-seat levels `M`–`L` - parked 2026-11-28 while raising the review bar ("never lower rungs")

## Required

- [Usage reviews](/quest/m0/telemetry/usage-reviews.md) - `quest usage` reads the posted review runs that hold each arm's findings

## Related

- [M writer effort readout](/quest/m1/m-writer-effort-readout.md) - the writer A/B decided on the same metric
- [Routing evidence archive](https://github.com/kixel-ai/quest/blob/00ccce59737cbe982152be3e9d2916aebf9520eb/quest/m1/routing-evidence/README.md#L245-L310) - the audit readout behind this
