# [XS] Parse a decisions marker on quest review statuses

## Goal

Every reader of the `quest review` commit status accepts an optional trailing `, decisions` marker on a passing status and reports it, while no writer emits it yet. This lets land watchers on other hosts and the deployed Worker update before [the decision gate](/quest/m1/review-decision-gate.md) starts writing the marker.

Non-goals: emitting the marker, adding reviewer prompts or schema fields, and changing `quest status` output.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` after `quest review` round 2): ✅ parser before writer (rejected: a separate `quest decisions` commit-status context, which needs its own writer trust, staleness, and `--carry` handling). An older `ATTESTED` cannot match a suffixed status, so `statusHigh` (`packages/core/src/github/review-trust.ts`) stops seeing its high rating, and `unreviewedHigh` could let an uncovered high-risk head land.

- Extend `ATTESTED` with an optional trailing `(, decisions)?` group on passing outcomes (independent of `, unrecorded` if [slim-review-and-status.md](/quest/m1/slim-quest/slim-review-and-status.md) has already deleted `, unrecorded`), and expose it from the parsed review, unused for now.
- Cover every reader of the regex: `statusHigh`, `unrecordedOutcome`, `countedReview`'s parse, and through it the web rounds view (`packages/web/src/rounds.ts`).
- Test that a suffixed high status still rates the PR high in `statusHigh`, counts in `countedReview`, and keeps its unrecorded outcome.

## Related

- [Flag unasked consequential decisions in quest review](/quest/m1/review-decision-gate.md) - starts writing the marker once this has shipped to hosts
