# [M] Decision and maintainer-agreement telemetry

## Goal

Record every agent decision, dispute outcome, maintainer-load signal, and maintainer-agreement outcome — covering plans, writer/reviewer/advisor/coordinator choices, `--accept` requests, and merge picks — attributed to harness, model, effort, A/B arm/cohort, and `rulesVersion`, keeping the human-readable paper trail in GitHub PRs (`## Decisions`, `## Waiting`, and pick comments) while posting structured decision records to Kixel Quest's immutable R2 raw log via `quest/core`'s `DecisionRecord` schema ([kixel-ai/quest#1006](https://github.com/kixel-ai/quest/pull/1006)), and reporting agreement rates, maintainer load, and dispute outcomes in `quest usage` so gates are removed only once pre-registered thresholds (minimum N and confidence bound per category) prove safe.

Non-goals: server storage, Durable Object views, and `/factory` dashboards (owned by `kixel-ai/kixel.quest`); automatically lowering or removing any gate without maintainer sign-off.

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan` raising the bar + adopting Fable's `quest advise` review on PR #1003):

- Storage & paper trail? ✅ GitHub PRs keep the human-readable paper trail of surfaced decisions, and `quest` posts structured decision and agreement events (for everything, including merges) into Kixel Quest's immutable R2 raw log via the consolidated `quest/core` schema (rejected: `kixel.quest` only without a GitHub paper trail; deferring `kixel.quest` ingestion until `d1-exit` and `routing-view` finish).
- Attribution & missing metrics? ✅ Every decision is attributed to its proposing actor (role, harness, model, effort, A/B arm/cohort), `rulesVersion`, category (plan, architecture, public-api/wire, scope, review-dispute, review-accept, follow-up, merge-pick, local-choice), whether it was surfaced for approval or made unasked, and its observed outcome (agreed with recommendation, picked another option, typed override, reworked/iterated, or later reverted / named under `## Caused by`). Also capture:
  - **Maintainer load:** prompts per PR, time to answer, and `## Waiting` queue depth (so agreement rate never hides rubber-stamping or unsustainable prompt volume).
  - **Dispute outcomes per reviewer seat model:** whether the higher level or maintainer sided with the writer or the reviewer on every refuted finding.
  - **Pre-registered gate-removal thresholds:** any recommendation to relax or remove a gate must state a minimum sample size N and a confidence bound (e.g., Wilson 95% lower bound on agreement rate + upper bound on escape rate) per decision category, never a bare percentage.

Landed in [kixel-ai/quest#1053](https://github.com/kixel-ai/quest/pull/1053): every question a session asks and a person answers is a surfaced `DecisionRecord` (`src/cli/decisions.ts`), with its category and answer kind (never the question's words or option labels), answer time, the session's prompts on the PR, and the PR's `## Waiting` depth, posted by the record sender to `/decisions` and rolled up in `quest usage`'s `Decisions asked` table (agreement with N and a Wilson 95% interval, by `rulesVersion`, category, role, harness, model, effort, and arm). Merge picks, follow-up questions, and asked `--accept` requests arrive that way, categorized by the asking skill and the question's words.

Decided 2026-11-30 (maintainer, /quest-run on [#1053](https://github.com/kixel-ai/quest/pull/1053#issuecomment-7267680753)): ✅ land the asked-decision capture first and keep the rest here (rejected: finish the whole Goal in #1053).

What remains, as the agent planned it, for the implementer to revisit:

- **Unasked local choices:** each `Agent:` entry under a PR's `## Decisions` is an unasked `local-choice` decision of the session that wrote it, so `quest usage` can report the surfaced vs. unflagged share. The open problem is attribution: a later session that rewrites the whole body also carries the earlier entries, so neither "the session whose transcript holds the entry" nor "the PR's implementing session" counts each entry once. Settle the key before sending any.
- **Dispute rulings:** a `review-dispute` decision per refuted finding, recording whether the next round's reviewer, a higher level, or the maintainer (`quest review --accept`) sided with the writer or the reviewer, attributed to the reviewer's seat and the writer's, read from `quest review`'s saved rounds under `.git/quest/review/`; stall escalations too. `quest usage` adds writer-vs-reviewer win rates per reviewer seat model.
- **Outcomes:** set `outcome` to `reworked` when later rounds rework a decision's work and `reverted` when a later PR names its PR under `## Caused by`, resending the decision when either is observed.
- **`rulesVersion`:** a decision carries the version of the `quest` whose stop hook queued its session, which misattributes an answer when `quest` was upgraded between the answer and that stop; record the version at each answer, such as from a question hook, if the readout needs it exact.

Tests: unasked choices count once per entry across sessions that rewrite the body; disputes link to their round and both seats; outcomes update on resend; `quest usage --json` reports the surfaced share and per-seat dispute outcomes with N and confidence bounds.

## Related

- [Level-escalation A/B test](/quest/m0/rung-escalation-ab.md) - uses agreement rates and dispute outcomes in its readout
