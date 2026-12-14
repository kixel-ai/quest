# [M] Track auto-merge outcomes vs Ask-first exclusions in ClickHouse

## Goal

Record explicit merge-mode provenance (auto-merge vs manual `/quest-merge`) and `Ask first` exclusion reasons in ClickHouse telemetry, then surface actual auto-merged PR volume and 7-day escape rates alongside PRs held by `Ask first` exclusions (`quest-plan/*`, `quest-import/*`, rule/merge-gate edits, external authors, reviewer-flagged decisions, `AFK (unsure)` / hand-back PRs) in the built-in Quest dashboard (`packages/server/dashboards/`) and `quest query`.

Non-goals: proxy heuristics over current ClickHouse tables that cannot distinguish auto-merge from manual `/quest-merge`, pre-2026-12-08 counterfactual simulation, or auto-lowering merge gates without maintainer sign-off.

## Plan

Decided 2026-12-13 (afk, `/quest-afk` from pre-start `quest advise` on [operator-decisions-and-convergence.md](/quest/m1/insight/operator-decisions-and-convergence.md)): ✅ split auto-merge vs `Ask first` outcomes into this telemetry-backed follow-up quest rather than shipping misleading heuristics before merge-mode and exclusion provenance exist in ClickHouse.

- Extend `quest` telemetry, shared wire schemas (`packages/core`), and `packages/server` ClickHouse ingest to record merge-mode provenance (`auto_merge` vs manual pick) and `Ask first` hold reasons (including reviewer-flagged decisions once [review-decision-gate.md](/quest/m1/review-decision-gate.md) lands, changed rule/workflow paths, external author status, and `AFK (unsure)` holds).
- Deploy the ClickHouse ingest migration before releasing CLI senders that emit the new fields (per expand-before-contract).
- Add a flat read-only ClickHouse view for `quest_ro` comparing auto-merged vs `Ask first`-held PR volume and 7-day escape rates (`v_landed`, `v_escaped_bugs`), and surface it in the built-in Quest dashboard (`packages/server/dashboards/pages.ts`, `queries.ts`, `ui/dashboard.js`).

Tests: wire/ingest tests in `packages/server/test/` and seeded ClickHouse dashboard tests verifying auto-merge vs manual and `Ask first` hold breakdowns and 7-day escape attribution.

## Required

- [Flag unasked consequential decisions in quest review to hold auto-merge](/quest/m1/review-decision-gate.md) - produces the reviewer-flagged decision signal needed for `Ask first` exclusion tracking

## Related

- [Surface decision convergence and closed-unmerged spend in ClickHouse](/quest/m1/insight/operator-decisions-and-convergence.md) - sibling view for decision convergence and closed-unmerged wasted spend
