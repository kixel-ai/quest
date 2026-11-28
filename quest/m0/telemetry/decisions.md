# [M] Decision and maintainer-agreement telemetry

## Goal

Record every agent decision, dispute outcome, maintainer-load signal, and maintainer-agreement outcome — covering plans, writer/reviewer/advisor/coordinator choices, `--accept` requests, and merge picks — attributed to harness, model, effort, A/B arm/cohort, and `rulesVersion`, keeping the human-readable paper trail in GitHub PRs (`## Decisions`, `## Waiting`, and pick comments) while posting structured decision records to Kixel Quest's immutable R2 raw log via `quest/core`'s `DecisionRecord` schema ([Consolidated calibration wire schemas](/quest/m0/telemetry/calibration-schemas.md)), and reporting agreement rates, maintainer load, and dispute outcomes in `quest usage` so gates are removed only once pre-registered thresholds (minimum N and confidence bound per category) prove safe.

Non-goals: server storage, Durable Object views, and `/factory` dashboards (owned by `kixel-ai/kixel.quest`); automatically lowering or removing any gate without maintainer sign-off.

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan` raising the bar + adopting Fable's `quest advise` review on PR #1003):

- Storage & paper trail? ✅ GitHub PRs keep the human-readable paper trail of surfaced decisions, and `quest` posts structured decision and agreement events (for everything, including merges) into Kixel Quest's immutable R2 raw log via the consolidated `quest/core` schema (rejected: `kixel.quest` only without a GitHub paper trail; deferring `kixel.quest` ingestion until `d1-exit` and `routing-view` finish).
- Attribution & missing metrics? ✅ Every decision is attributed to its proposing actor (role, harness, model, effort, A/B arm/cohort), `rulesVersion`, category (plan, architecture, public-api/wire, scope, review-dispute, review-accept, follow-up, merge-pick, local-choice), whether it was surfaced for approval or made unasked, and its observed outcome (agreed with recommendation, picked another option, typed override, reworked/iterated, or later reverted / named under `## Caused by`). Also capture:
  - **Maintainer load:** prompts per PR, time to answer, and `## Waiting` queue depth (so agreement rate never hides rubber-stamping or unsustainable prompt volume).
  - **Dispute outcomes per reviewer seat model:** whether the higher level or maintainer sided with the writer or the reviewer on every refuted finding.
  - **Pre-registered gate-removal thresholds:** any recommendation to relax or remove a gate must state a minimum sample size N and a confidence bound (e.g., Wilson 95% lower bound on agreement rate + upper bound on escapes/bad-audit rate) per decision category, never a bare percentage.

Agent's choices, for the implementer to revisit:

- **Capture points in `quest`:**
  - Extend `quest messages` / `quest sender` to extract asked prompt outcomes (`kind: "answer"` — skill, category, recommended vs. picked, session model/effort, time-to-answer, and prompt count per PR) and post them as `DecisionRecord`s.
  - Capture merge picks in `quest merge` / `/quest-merge` (whether the maintainer agreed with the merge recommendation, picked `/quest-advise`, skipped, or deleted; and whether a PR that auto-merged later escaped or reverted).
  - Capture `quest review --accept`, stall escalations, and dispute outcomes (recording which side the escalated level or maintainer backed, attributed to the reviewer seat model and writer model).
  - Parse structured `## Decisions` bullets from PR bodies and `## Waiting` queue depth from `quest waiting` so unasked local choices and queue load are linked to the PR's writer model/effort and `rulesVersion`, and cross-referenced with [Manual post-hoc frontier PR audits](/quest/m0/audit-pr.md).
- **`quest usage` readout:** add a `decisions` rollup (agreement rate with Wilson 95% confidence interval and N, surfaced vs. unflagged share, override rate, maintainer prompts/PR and median answer time, and dispute writer-vs-reviewer win rate per seat model) grouped by `rulesVersion`, category, role, model, effort, and arm.

Tests: `quest sender` queues and posts `DecisionRecord`s (retrying on 5xx, matching existing queue behavior); `quest usage --json` reports agreement rates with N and confidence bounds, maintainer load metrics, and per-seat dispute outcomes grouped by `rulesVersion`, category, model, effort, and arm; merge picks and `--accept` outcomes link cleanly to their proposing session.

## Waiting

- kixel-ai/kixel.quest: pins the consolidated `quest/core` commit from [Consolidated calibration wire schemas](/quest/m0/telemetry/calibration-schemas.md) and deploys `POST /decisions` ingestion and R2 raw-log derivation. Check that `kixel-ai/kixel.quest`'s `src/` routes `POST /decisions`.

## Required

- [Consolidated calibration wire schemas](/quest/m0/telemetry/calibration-schemas.md) - defines `DecisionRecord` and `DecisionUpload` in `quest/core`

## Related

- [Manual post-hoc frontier PR audits](/quest/m0/audit-pr.md) - rates unflagged and asked decisions 0–10 and detects hidden decisions
- [Raise the decision bar and delete afk merge](/quest/m0/decision-bar-and-afk.md) - defines the tiered decision surfacing rules that produce the paper trail
- [Level-escalation A/B test](/quest/m0/rung-escalation-ab.md) - uses agreement rates and dispute outcomes in its readout
