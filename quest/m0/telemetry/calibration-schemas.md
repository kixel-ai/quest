# [S] Consolidated calibration wire schemas in quest/core

## Goal

Land every new calibration wire shape and strict parser in `quest/core` in one schema-only PR — sending nothing from the CLI yet — so `kixel-ai/kixel.quest` pins and deploys one schema update for the entire bar-raising package instead of four sequential pin bumps:

- `src/core/reviews.ts`: optional `rung` (`0..6`), `disputes` (`PostedDispute[]`: `{ roundId, finding, path, start, end, title, body, refutation, reviewerReply }`), `rulesVersion` (`string`), `escalation` (`{ cohort, arm, startingRung, escalatedRung }`), and `nitFix` (`{ baseHead: string; diffLines: number }`, paired with `outcome: "passed nit-fix"` in `RUN_OUTCOMES` — also recognized in `src/github/review-trust.ts`'s `Outcome`/`ATTESTED` when wired by `advise-stop.md` — so `parseReviews` accepts a passing post on a verified nit-fix head `H2` referencing the prior `>= 9/10` head `H1` with `rounds: []`) on `ReviewRun`, plus optional `body` and optional `patch` (`{ oldText: string; newText: string }[]`, exact head-bound edits for `--nit-fix`-eligible low notes) on `PostedFinding` and optional `notes` (`PostedFinding[]`) on `PostedRound` so posted review runs carry full dispute context and machine-verifiable low-severity notes across hosts. Update `parseReviews` to validate `outcome: "passed"` after parsing `outcomes` so a `"passed"` run may retain gating findings only when every such finding has a matching `"refuted"` `FindingOutcome` in the same post (for binding cross-seat arbitration while preserving raw findings for calibration).
- `src/core/record.ts`: add `"auditing"` to `ROLES`.
- `src/core/decisions.ts`: `DecisionRecord` and `DecisionUpload` (strict parser covering actor role/harness/model/effort/arm/cohort, category, surfaced state, outcome, maintainer-load metrics, dispute outcomes per seat model, and `rulesVersion`).
- `src/core/audits.ts`: `AuditRecord` and `AuditUpload` (strict parser covering PR identity, merge SHA, auditor, `evidenceComplete`, blinded-bundle metadata, `rulesVersion`, `auditPromptVersion`, `plan` 0–10, `decisions[]` 0–10, `findings[]` 0–10 + calibrated `severity: "high" | "medium" | "low" | "noise"`, `missedFindings[]`, `recommendations[]`, and `overall` 0–10 + `flagForCalibration`).

Non-goals: CLI senders or readers (owned by [Score-progress and dispute stall detection](/quest/m0/advise-stop.md), [Rung-escalation A/B test](/quest/m0/rung-escalation-ab.md), [Decision and maintainer-agreement telemetry](/quest/m0/telemetry/decisions.md), and [Manual post-hoc frontier PR audits](/quest/m0/audit-pr.md)); server ingestion and Durable Object views (owned by `kixel-ai/kixel.quest`).

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan` adopting Fable's `quest advise` review on PR #1003):

- Schema rollout? ✅ Consolidate all four calibration wire changes (`rung`/`disputes`/`rulesVersion`/`escalation`/`body`/`notes` on `ReviewRun`, `decisions.ts`, `audits.ts` + `"auditing"`) into one schema-only `quest/core` PR so `kixel-ai/kixel.quest` pins and deploys once (rejected: four separate schema PRs and four sequential `kixel.quest` deploys).

Follow `quest/m0/telemetry/README.md`'s wire discipline: keep all parsers strict (reject unknown/extra fields, out-of-range scores, and malformed IDs). Because Kixel Quest's `just rebuild` replays immutable historical R2 log entries (`src/raw.ts`) written before these fields existed, allow the new `ReviewRun` / `PostedRound` / `PostedFinding` fields to be absent on previously stored R2 log entries (matching how `riskFile` is handled in `src/core/reviews.ts`), while validating them strictly whenever present; add no shims or migrations for anything else. Export all new types and parsers from `src/core/index.ts`.

Tests: unit tests for every new parser (`parseReviews` with and without `rung`/`disputes`/`rulesVersion`/`escalation`/`nitFix`/`body`/`patch`/`notes`, including `outcome: "passed nit-fix"` accepting empty `rounds: []` only when `nitFix` is present and `outcome: "passed"` allowing gating findings only when every gating finding has a matching `"refuted"` `FindingOutcome` in the same post, `parseDecisions`, `parseAudits` with `evidenceComplete`, `"auditing"` in `ROLES`) verifying valid payloads pass and malformed/extra/out-of-range fields throw.

## Related

- [Score-progress and dispute stall detection](/quest/m0/advise-stop.md) - sends and reads `rung`, `disputes`, `rulesVersion`, `body`, and `notes`
- [Rung-escalation A/B test](/quest/m0/rung-escalation-ab.md) - sends and reads `escalation`
- [Decision and maintainer-agreement telemetry](/quest/m0/telemetry/decisions.md) - sends and reads `DecisionRecord`
- [Manual post-hoc frontier PR audits](/quest/m0/audit-pr.md) - sends and reads `AuditRecord`, `evidenceComplete`, and `"auditing"`
