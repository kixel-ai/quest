# [M] Historical Astra audit and model/effort ranking

## Goal

Run [quest audit-pr](/quest/m0/audit-pr.md) across historical merged PRs using `gpt-6.2-astra` (`codex`) — at `high` effort for `M`/`L`/`XL` PRs and `medium` effort for `XS`/`S` PRs — to score past quest plans, decisions, review findings, and code quality (0–10), publish a full model × effort ranking of writers and reviewers, confirm our telemetry collects enough signal to calibrate gates, and recommend updated initial writer and reviewer rung settings (including whether Fable earns its keep on rung 6).

Non-goals: building the `quest audit-pr` CLI or Kixel Quest's audit endpoints ([Manual post-hoc frontier PR audits](/quest/m0/audit-pr.md) owns the CLI, `kixel-ai/kixel.quest` owns the server); changing shipped model tables without maintainer review of the ranking readout.

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan` raising the bar):

- Initial settings vs. historical audit? ✅ Keep the updated rung table as our initial settings now while queueing a full historical ranking of previous decisions, findings, plans, and quality using `gpt-6.2-astra` (`high` for `M`+, `medium` for `XS`/`S`) to calibrate the best initial writer/reviewer settings and verify we are collecting enough metrics.

Recommended, for the implementer to confirm:

- Run `quest audit-pr` across merged PRs in the active Quest repositories (starting with `kixel-ai/quest`, `kixel-ai/kixel.quest`, `moq-dev/moq`, and `moq-dev/moq.pro`, covering the recent window that has full posted review rounds and session attribution) with `--harness codex --model gpt-6.2-astra --effort high` for `M`/`L`/`XL` PRs and `--effort medium` for `XS`/`S` PRs.
- Post every audit record to Kixel Quest's raw R2 log so the historical baseline sits beside ongoing audits and feeds `/factory` calibration views.
- Produce a concise ranking readout in this quest's PR body covering:
  - writer model × effort × size: mean plan score, decision quality score, unflagged-decision rate, overall merge score, 7-day escape rate, and cost per merged PR;
  - reviewer model × effort × rung: calibrated finding severity distribution (`high` / `medium` / `low` / `noise` compared against the reviewer's original severity), mean finding quality score (0–10), refutation rate, missed escapes, and cost per PR (specifically evaluating Neon vs. Astra vs. Fable on top rungs);
  - coverage gaps (any missing attribution fields preventing a clean decision);
  - concrete recommendations for initial `WRITERS` and `REVIEW_RUNGS` entries, put to the maintainer as choices in the PR.

Tests: dry-run verification that the batch selector assigns Astra `high` to `M`/`L`/`XL` (and unknown-size) PRs and Astra `medium` to `XS`/`S` PRs, skips already-audited PRs via Kixel Quest, and prints per-model/per-effort aggregates without double-counting.

## Required

- [Manual post-hoc frontier PR audits](/quest/m0/audit-pr.md) - provides `quest audit-pr`, its Kixel Quest ingestion, and cross-host deduplication

## Related

- [Add Neon, Astra, and Fable to top review rungs](/quest/m0/review-third-seat.md) - initial top-rung settings this ranking calibrates
- [Routing evidence](/quest/m0/routing-evidence/README.md) - prior observational baselines and readouts
