# [M] Historical Astra audit and model/effort ranking

## Goal

Run [quest audit-pr](/quest/m0/audit-pr.md) across historical merged PRs using `gpt-6.2-astra` (`codex`) — at `high` effort for `M`/`L`/`XL` PRs and `medium` effort for `XS`/`S` PRs — to backport and store every historical plan score, attributed decision, and calibrated review finding (`high`/`medium`/`low`/`noise` severity + 0–10 quality) in Kixel Quest via the exact same `quest/core` `AuditRecord` schema (`POST /audits`) used for ongoing audits, publish a full model × effort ranking for all historically observed writer and reviewer configurations, verify our telemetry collects enough signal to calibrate gates, and recommend updated initial writer and reviewer settings.

Non-goals: building the `quest audit-pr` CLI or Kixel Quest's audit endpoints ([Manual post-hoc frontier PR audits](/quest/m0/audit-pr.md) owns the CLI, `kixel-ai/kixel.quest` owns the server); evaluating the new rung 6 panel (`Neon high + Astra high + Fable medium`) before posted reviews from that panel accumulate post-rollout; changing shipped model tables without maintainer review of the ranking readout.

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan` raising the bar):

- Initial settings vs. historical audit? ✅ Keep the updated rung table as our initial settings now while queueing a full historical ranking of previous decisions, findings (with calibrated severity), plans, and quality using `gpt-6.2-astra` (`high` for `M`+, `medium` for `XS`/`S`) to calibrate the best initial writer/reviewer settings and verify we are collecting enough metrics.
- Backport storage? ✅ Backport and store all historical Astra findings, decisions, and plan scores in Kixel Quest using the exact same `quest/core` `AuditRecord` schema (`POST /audits`) and R2 raw-log / Durable Object views as ongoing audits so historical and live data align directly.

Recommended, for the implementer to confirm:

- Run `quest audit-pr` across merged PRs in the active Quest repositories (starting with `kixel-ai/quest`, `kixel-ai/kixel.quest`, `moq-dev/moq`, and `moq-dev/moq.pro`, covering the recent window that has full posted review rounds and session attribution) with `--harness codex --model gpt-6.2-astra --effort high` for `M`/`L`/`XL` PRs (and unknown-size PRs) and `--effort medium` for `XS`/`S` PRs.
- Persist every historical audit record into Kixel Quest through `POST /audits` (reusing `quest audit-pr`'s atomic claim and idempotent upsert so multi-host or resumed backport runs never duplicate rows) so every historical plan score, attributed decision, and calibrated finding (`high`/`medium`/`low`/`noise`) aligns with ongoing audits in `/factory` calibration views.
- Produce a concise ranking readout in this quest's PR body covering all **historically observed** configurations:
  - writer model × effort × size: mean plan score, decision quality score, unflagged-decision rate, overall merge score, 7-day escape rate, and cost per merged PR;
  - reviewer model × effort × rung (for configurations observed in the historical window, such as Sol, Opus, Sonnet, and earlier Fable runs): calibrated finding severity distribution (`high` / `medium` / `low` / `noise` compared against the reviewer's original severity), mean finding quality score (0–10), refutation rate, missed escapes, and cost per PR;
  - coverage gaps (any missing attribution fields preventing a clean decision);
  - concrete recommendations for initial `WRITERS` and `REVIEW_RUNGS` entries, put to the maintainer as choices in the PR.
- Defer comparing the **new rung 6 panel** (`Neon high + Astra high + Fable medium`) to post-rollout ongoing audits once [Add Neon, Astra, and Fable to top review rungs](/quest/m0/review-third-seat.md) has accumulated posted reviews in Kixel Quest, rather than extrapolating from older `Fable xhigh` runs.

Tests: dry-run verification that the batch selector assigns Astra `high` to `M`/`L`/`XL` (and unknown-size) PRs and Astra `medium` to `XS`/`S` PRs, uses `POST /audits/claim` + `POST /audits` with the shared `AuditRecord` schema to backport historical records idempotently into Kixel Quest, and prints per-model/per-effort aggregates without double-counting.

## Required

- [Manual post-hoc frontier PR audits](/quest/m0/audit-pr.md) - provides `quest audit-pr`, the shared `AuditRecord` schema, Kixel Quest ingestion, and cross-host atomic claiming

## Related

- [Add Neon, Astra, and Fable to top review rungs](/quest/m0/review-third-seat.md) - new rung 6 panel whose Fable medium ROI is evaluated from post-rollout audits
- [Routing evidence](/quest/m0/routing-evidence/README.md) - prior observational baselines and readouts
