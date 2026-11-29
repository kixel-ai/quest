# [M] Historical Astra audit and model/effort ranking

## Goal

Run [quest audit-pr](/quest/m0/audit-pr.md) (`--since <14d> --all`) across all merged PRs from the last 14 days (~1,000–1,500 PRs across active repositories; budget ~$2.5k–$4k) using `gpt-6.2-astra` (`codex`) at `high` effort for every size — to:

1. Backport and store every historical plan score, attributed decision, calibrated review finding (`high`/`medium`/`low`/`noise` severity + 0–10 quality), missed finding (`missedFindings[]`), and code recommendation (`recommendations[]`) in Kixel Quest via the exact same `quest/core` `AuditRecord` schema (`POST /audits`) used for ongoing audits.
2. Publish a full model × effort ranking for all historically observed writer and reviewer configurations, verify our telemetry collects enough signal to calibrate gates, and recommend updated initial writer and reviewer settings.
3. File follow-up quests in the owning repositories for verified still-live bugs or high-leverage improvements surfaced by `missedFindings[]` / `recommendations[]`, so the backfill improves the codebase at the same time it calibrates the models.

Non-goals: building the `quest audit-pr` CLI or Kixel Quest's audit endpoints ([Manual post-hoc frontier PR audits](/quest/m0/audit-pr.md) owns the CLI, `kixel-ai/kixel.quest` owns the server); auditing pre-14-day PRs; evaluating the new `XXL` review panel (`Astra xhigh + Fable high + Neon high`) before posted reviews from that panel accumulate post-rollout; changing shipped model tables without maintainer review of the ranking readout.

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan` raising the bar + Fable's `quest advise` follow-up on PR #1003):

- Window & budget? ✅ All merged PRs in the last 14 days (~1,000–1,500 PRs across active Quest repos, ~$2.5k–$4k) using `quest audit-pr --since <14d> --all` with `gpt-6.2-astra` (`high` for `M`+, `medium` for `XS`/`S`, the latter replaced below), AND record all new `missedFindings[]` and `recommendations[]` so we calibrate models and improve the code at the same time (rejected: 300–500 stratified sample; all ~5,000 PRs since Nov 1 at ~$10k–$12k).
- Backport storage & dedupe? ✅ Backport and store all historical Astra findings, decisions, missed findings, recommendations, and plan scores in Kixel Quest using the exact same `quest/core` `AuditRecord` schema (`POST /audits`), deduplicating with `GET /audits` readback before each PR plus idempotent `POST /audits` (single-operator manual run; rejected: `POST /audits/claim` distributed leases).

Decided 2026-11-28 (maintainer, `/quest-run`), with the [audit ladder](/quest/m0/audit-pr.md):

- XS/S effort? ✅ The `XS`/`S` pass moves from Astra `medium` to Astra `high`, matching the audit ladder's Astra `high` at every level, and the dry-run budget stop still applies (rejected: Astra `medium` for `XS`/`S`).

Recommended, for the implementer to confirm:

- Both passes and the dry run cover only PRs merged before the [audit ladder](/quest/m0/audit-pr.md) ships, bounded explicitly with `--until <ship-date>`, the ladder's ship date, so a pass run after launch never pays for, or pre-empts the automatic ladder on, a newer PR ([maintainer, 2026-11-28](https://github.com/kixel-ai/quest/pull/1014#issuecomment-7248967748)).
- Run `quest audit-pr` across active Quest repositories (`kixel-ai/quest`, `kixel-ai/kixel.quest`, `moq-dev/moq`, `moq-dev/moq.pro`, plus `kixel-ai/dotfiles`, `kixel-ai/kixel.ai`, `moq-dev/hang.live` where active in the 14-day window) in two `--size`-filtered passes using `audit-pr.md`'s `--size` flag, larger PRs first so a budget stop drops the `XS`/`S` pass rather than the PRs with the most signal:
  - `quest audit-pr --since <14-days-ago> --until <ship-date> --all --size M,L,XL,unknown --harness codex --model gpt-6.2-astra --effort high`
  - `quest audit-pr --since <14-days-ago> --until <ship-date> --all --size XS,S --harness codex --model gpt-6.2-astra --effort high`
- Before either paid pass, run the dry run from Tests, with the same `--since` and `--until` bounds, across every repository and report each pass's qualifying PR count, its projected cost at Astra `high`'s per-PR cost (higher for `XS`/`S` than the `medium` pass the $4k was approved with), and the share of PRs with `evidenceComplete: true`; stop for the maintainer when the projected cost exceeds the approved $4k (the rejected ~5,000 PRs since Nov 1 implies up to ~2,500 in 14 days), and rank missed findings only over complete-evidence PRs.
- Enrich review rounds from `.git/quest/review/` across hosts whenever available so low-severity notes and finding rationales are present; mark any PR where any expected round remains missing or incomplete `evidenceComplete: false`, treat PR-wide missed-finding metrics as unknown for that PR, and keep per-finding quality scores only for rounds whose own evidence is complete (reporting the incomplete share beside the table).
- Re-read `GET /audits` immediately before each PR — using `audit-pr.md`'s explicit-auditor dedupe rule (skipping only PRs that already have an Astra audit for `mergeSha`, even if a Neon audit already exists, skipping already-completed Astra PRs on resume, and leaving PRs pending for retry rather than falling back to Neon if Astra hits a rate limit or outage) — and post each completed `AuditRecord` through idempotent `POST /audits`.
- Triage high-severity `missedFindings[]` and concrete `recommendations[]` against each repository's current `main`: drop anything already fixed since merge, and list verified still-live defects/improvements in this PR's `## Follow-ups` (or as new quests in `kixel-ai/quest` for this repository's own findings) so they enter `/quest-plan` in their owning repositories.
- Produce a concise ranking readout in this quest's PR body covering all **historically observed** configurations:
  - writer model × effort × size: mean plan score, decision quality score, unflagged-decision rate, overall merge score, 7-day escape rate, and cost per merged PR;
  - reviewer model × effort × level (for configurations observed in the 14-day window, such as Sol, Opus, Sonnet, and earlier Fable runs): calibrated finding severity distribution (`high` / `medium` / `low` / `noise` compared against the reviewer's original severity), mean finding quality score (0–10), refutation rate, unique valid findings per seat, missed escapes, and cost per PR;
  - coverage gaps (any missing attribution fields preventing a clean decision);
  - concrete recommendations for the writer and review ladders' entries, put to the maintainer as choices in the PR.
- Defer comparing the **new `XXL` panel** (`Astra xhigh + Fable high + Neon high`) to post-rollout ongoing audits once [Add Neon, Astra, and Fable to top review rungs](/quest/m0/review-third-seat.md) has accumulated posted reviews in Kixel Quest, rather than extrapolating from older `Fable xhigh` runs.

Tests: dry-run verification that `--since <14d> --until <ship-date> --all` selects every merged PR in the 14-day window merged before the audit ladder's ship date (including XS/S low/medium PRs) and excludes one merged on that date, assigns Astra `high` to every size in both passes, re-reads `GET /audits` before each PR and posts idempotently via `POST /audits` using the shared `AuditRecord` schema (including `missedFindings[]` and `recommendations[]`), and aggregates per-model/per-effort rankings without double-counting.

## Required

- [Manual post-hoc frontier PR audits](/quest/m0/audit-pr.md) - provides `quest audit-pr --all`, blinded audit bundles, the shared `AuditRecord` schema, and Kixel Quest `GET`/`POST /audits`

## Related

- [Add Neon, Astra, and Fable to top review rungs](/quest/m0/review-third-seat.md) - new `XL` and `XXL` panels whose Neon and Fable ROI is evaluated from post-rollout audits
- [Routing evidence](/quest/m0/routing-evidence/README.md) - prior observational baselines and readouts
