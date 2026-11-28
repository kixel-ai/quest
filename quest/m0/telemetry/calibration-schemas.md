# [S] Consolidated calibration wire schemas in quest/core

## Goal

Land every new calibration wire shape and strict parser in `quest/core` in one schema-only PR — sending nothing from the CLI yet — so `kixel-ai/kixel.quest` pins and deploys one schema update for the entire bar-raising package instead of four sequential pin bumps:

- `src/core/reviews.ts`: optional `rung` (`0..6`), `disputed` (`boolean`), `rulesVersion` (`string`), and rung-escalation experiment fields (`escalation?: { cohort, arm, startingRung, escalatedRung }`) on `ReviewRun`.
- `src/core/record.ts`: add `"auditing"` to `ROLES`.
- `src/core/decisions.ts`: `DecisionRecord` and `DecisionUpload` (strict parser covering actor role/harness/model/effort/arm/cohort, category, surfaced state, outcome, maintainer-load metrics, dispute outcomes per seat model, and `rulesVersion`).
- `src/core/audits.ts`: `AuditRecord` and `AuditUpload` (strict parser covering PR identity, merge SHA, auditor, blinded-bundle metadata, `rulesVersion`, `auditPromptVersion`, `plan` 0–10, `decisions[]` 0–10, `findings[]` 0–10 + calibrated `severity: "high" | "medium" | "low" | "noise"`, `missedFindings[]`, `recommendations[]`, and `overall` 0–10 + `flagForCalibration`).

Non-goals: CLI senders or readers (owned by [Score-progress and dispute stall detection](/quest/m0/advise-stop.md), [Rung-escalation A/B test](/quest/m0/rung-escalation-ab.md), [Decision and maintainer-agreement telemetry](/quest/m0/telemetry/decisions.md), and [Manual post-hoc frontier PR audits](/quest/m0/audit-pr.md)); server ingestion and Durable Object views (owned by `kixel-ai/kixel.quest`).

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan` adopting Fable's `quest advise` review on PR #1003):

- Schema rollout? ✅ Consolidate all four calibration wire changes (`rung`/`disputed`, escalation A/B fields, `decisions.ts`, `audits.ts` + `"auditing"`, and `rulesVersion`) into one schema-only `quest/core` PR so `kixel-ai/kixel.quest` pins and deploys once (rejected: four separate schema PRs and four sequential `kixel.quest` deploys).

Follow `quest/m0/telemetry/README.md`'s wire discipline: keep all parsers strict (reject unknown/extra fields, out-of-range scores, and malformed IDs) and keep existing `ReviewRun` fields backward-compatible with older posts during the deploy window by allowing the new fields to be omitted on older records while validating them strictly when present. Export all new types and parsers from `src/core/index.ts`.

Tests: unit tests for every new parser (`parseReviews` with and without `rung`/`disputed`/`rulesVersion`/`escalation`, `parseDecisions`, `parseAudits`, `"auditing"` in `ROLES`) verifying valid payloads pass and malformed/extra/out-of-range fields throw.

## Related

- [Score-progress and dispute stall detection](/quest/m0/advise-stop.md) - sends and reads `rung`, `disputed`, and `rulesVersion`
- [Rung-escalation A/B test](/quest/m0/rung-escalation-ab.md) - sends and reads `escalation`
- [Decision and maintainer-agreement telemetry](/quest/m0/telemetry/decisions.md) - sends and reads `DecisionRecord`
- [Manual post-hoc frontier PR audits](/quest/m0/audit-pr.md) - sends and reads `AuditRecord` and `"auditing"`
