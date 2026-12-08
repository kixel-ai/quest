# [S] Read out LLM risk-classifier value against deterministic path and size rules

## Goal

Run a read-only readout over live merged PRs (zero extra LLM or replay tokens) measuring whether Haiku's LLM risk classification (`CLASSIFIERS` in `packages/cli/src/models.ts`) adds statistically or operationally meaningful signal for 7-day escape rate or realized `## Caused by` blast-radius severity beyond deterministic `RISK.md` path rules and diff-size escalation, and put the decision to the maintainer to either keep the LLM classifier or delete it from `quest review`.

Non-goals: running a live classifier A/B before deterministic rules and severity telemetry settle; weakening `ALWAYS_HIGH` or the built-in `medium` floor for agent instructions; maintaining an offline classifier benchmark.

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` of evals and pipeline confidence):

- **Readout vs passive charts.** ✅ Run a dedicated read-only readout in `m1` once severity attribution, narrowed `RISK.md` high paths, and diff-size escalation have collected live data, deciding whether Haiku classification earns its call or should be removed (rejected: keeping Haiku classification indefinitely and judging passively from `/routing` charts). Why: the 2026-11-28 audit found Haiku's risk tier added no significant escape signal once PR size was known (`p ≈ 0.3` over 775 PRs), and every review level now runs two cross-family seats regardless of tier.

What to measure and report:

- **Classifier-free baseline tier:** Define each PR's deterministic classifier-free tier explicitly from `packages/core/src/core/risk.ts`: `high` if any changed path matches `heldHigh(riskFile)` (`ALWAYS_HIGH` + narrowed `RISK.md` `## High`), `low` if every changed path is covered by `lowCovering(lowPaths(riskFile), heldHigh(riskFile), paths)` and `!addsPlans(files)` (respecting `NEVER_LOW` and the built-in instruction-file medium floor), and **`medium` otherwise** (the unshifted fallback). Apply diff-size escalation ([review-level-oversized-diffs.md](/quest/m1/review-level-oversized-diffs.md)) separately to effective size when comparing actual versus classifier-free review levels (`reviewLevel(effectiveSize, tier)`).
- Query posted `review_runs` (`risk.classified`, final `risk.tier`, `risk.classifier`, `level`) joined with merged PR diff size, that deterministic classifier-free baseline tier, and mature 7-day `## Caused by` escapes with `severity` (`low` / `medium` / `high`).
- Isolate every PR where Haiku's recorded `risk.classified` differs from the deterministic baseline tier (including `low -> medium` and `low -> high` lifts on `lowCovering` paths, `medium -> high` lifts, and `medium -> low` drops on non-`NEVER_LOW` paths). Report share of PRs shifted by direction, added or saved review cost per PR, 7-day escape rate, and realized `high`/`medium`/`low` severity distribution with uncertainty bounds (Wilson 95% intervals and likelihood-ratio or Fisher test controlling for diff size and deterministic tier).
- Put the decision to the maintainer with the readout: keep Haiku classification as-is, restrict it to a narrower subset, or delete the LLM classifier call and rely on deterministic path + diff-size tiering.

## Role

- advice

## Waiting

- Severity and narrowed-risk sample: Wait for roughly 2 to 3 weeks of merged PRs with mature 7-day escape windows after severity attribution, narrowed `RISK.md` high paths, and diff-size escalation land. Check mature PR counts in Kixel Quest (`quest query`).

## Required

- [Caused by lines carry a severity](/quest/m1/caused-by-severity.md) - records realized breakage blast radius beside the culprit's risk tier
- [Narrow RISK.md high tier to hard-to-undo changes](/quest/m1/risk-narrow-high-tier.md) - establishes the narrowed deterministic path baseline before measuring LLM-only shifts
- [Raise or flag review level when a diff outgrows its size label](/quest/m1/review-level-oversized-diffs.md) - establishes deterministic diff-size escalation before measuring LLM-only shifts

## Related

- [Routing view: quality against cost for every cell](/quest/m0/insight/routing-view.md) - risk-tier escape charts by severity
- [Surface human-vs-AI decision convergence and reviewer ROI in ClickHouse](/quest/m0/insight/operator-decisions-and-convergence.md) - classifier override rate views
