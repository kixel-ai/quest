# [L] Manual post-hoc frontier PR audits (0–10 ratings)

## Goal

Add a manual, read-only `quest audit-pr` command (distinct from `quest audit`, which prints shipped repository audit definitions) that audits merged PRs after the fact using frontier models — alternating `gemini-4-neon` (`high` via `agy`) and `gpt-6.2-astra` (`high` via `codex`) with a ~10% overlap sample to calibrate inter-auditor agreement — and posts structured, attributed 0–10 ratings to Kixel Quest's immutable R2 raw log via a `quest/core` wire schema:

- **Original quest plan quality (0–10):** was the plan clear, well-scoped, and accurate, or did an underspecified/bad plan force the writer to guess?
- **Every decision made (0–10 each):** attributed to the writer, reviewer, advisor, or coordinator (model, effort, arm), recording whether the decision was good, whether it was pressured by a reviewer, whether it was surfaced for approval or hidden, and whether it should have asked the maintainer.
- **Every review finding (0–10 each + calibrated severity):** attributed to the reviewer seat (model, effort, rung), re-classifying each finding's true severity (`high` | `medium` | `low` | `noise`) alongside a 0–10 quality score so reviewer severity calibration and low-value noise/slop are measured directly.
- **Overall merge readiness (0–10):** whether the PR should have landed as-is, needed rework, or missed issues later seen in `## Caused by`.

Supports auditing one named PR (`quest audit-pr <pr>`) or a batch of unaudited qualifying merged PRs (`quest audit-pr --since <date>`, deduplicated against Kixel Quest's stored audits so multi-host runs never re-audit the same PR or double-count the overlap sample; selecting 100% of `M`/`L`/`XL`, high-risk, 3+-round, decision-bearing, or unknown-size/tier PRs, plus a deterministic 20% sample of known `XS`/`S` low/medium PRs).

Non-goals: an automated background host poller/daemon (kept manual for now until calibration proves its value; automating host execution is a future follow-up in `kixel-ai/dotfiles`); blocking merges on audit scores; synthetic throwaway evals (this audits real merged production PRs).

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan` raising the bar):

- Coverage? ✅ 100% of non-trivial merged PRs (`M`/`L`/`XL`, any high-risk PR, any PR with 3+ review rounds, stall escalation, or recorded decisions, plus unknown size/tier) + deterministic 20% random sample of known `XS`/`S` low/medium PRs (rejected: 100% of every merged PR regardless of size; weekly hand-run batch only; pre-merge audit gate).
- Auditor models? ✅ Alternate `gemini-4-neon` (`high` via `agy`) and `gpt-6.2-astra` (`high` via `codex`), with a ~10% overlap sample audited by both to measure inter-auditor agreement, plus `--harness`/`--model`/`--effort` overrides (used by [Historical Astra audit and model/effort ranking](/quest/m0/audit-pr-backfill.md)) (rejected: Neon-only with Astra fallback).
- Execution mode? ✅ Manual `quest audit-pr` CLI command for now ("Let's keep it manual for right now"), posting structured 0–10 records to Kixel Quest's R2 raw log (rejected: always-on host polling daemon now; post-merge merge-queue hook).
- Storage & feedback loop? ✅ `quest/core` strict audit schema posted to Kixel Quest's R2 raw log; Kixel Quest (tracked in `kixel-ai/kixel.quest`) surfaces low-scoring PRs (e.g., any plan or decision `< 6`, or an unflagged consequential decision) in its inbox/digest for calibration review.

Follow `quest/m0/telemetry/README.md`'s server-first wire order: first land a schema-only PR adding `src/core/audits.ts` and `"auditing"` in `ROLES` (`src/core/record.ts`) to `quest/core` so `kixel-ai/kixel.quest` can pin it and deploy `POST /audits` + `GET /audits`, then land the `quest audit-pr` CLI once `## Waiting` clears.

Recommended, for the implementer to confirm:

- **Command naming:** Keep `quest audit-pr` and explicitly distinguish it in `--help` and README from `quest audit` (shipped repository audit definitions under `assets/audits/`).
- **Read-only runner:** Reuse `quest advise`'s read-only `agy` and `codex` runners (`src/cli/review.ts` / `src/cli/advise.ts`) against an isolated export of the merged commit and its parent diff, with strict deny rules (no edits, no shell, no network, no reads outside the export).
- **Audit bundle inputs:** For each merged PR, gather:
  - the original quest file as of the PR's base commit (if a quest branch, plus the planning PR/author metadata when available);
  - the merged diff (`merge^1..merge`);
  - the PR body, comments, and `## Decisions` / `## Waiting` / `## Models` records;
  - every review round and finding from Kixel Quest's posted review runs (via [Usage reviews](/quest/m0/telemetry/usage-reviews.md), with local `.git/quest/review/` fallback only for pre-post PRs), with each seat's model, effort, rung, and fixed/refuted/accepted disposition;
  - any later PRs naming this PR under `## Caused by` (as ground-truth escapes).
- **Deterministic sampling & auditor assignment:**
  - Qualifying check: if `size` is known `XS` or `S` AND `tier` is known `low` or `medium` AND `rounds < 3` AND not stalled AND no recorded decisions/accepts, sample deterministically with `sha256("audit-sample:" + repo + "#" + pr)` mod 100 < 20; every other merged PR (including unknown size or unknown tier) qualifies 100%.
  - Deduplication & atomic claiming: in `--since` batch mode, read already-audited `(repo, pr, auditor)` keys from Kixel Quest (`GET /audits`) and atomically claim each `(repo, pr, auditor)` work item with a lease via Kixel Quest (`POST /audits/claim`) **before** invoking the frontier model; `POST /audits` is idempotent on `(repo, pr, auditor, mergeSha)` so overlapping multi-host batches never double-pay and retries never store duplicate rows or skew the overlap sample. Pass `--force` only to re-audit explicitly.
  - Auditor selection: `sha256("audit-model:" + repo + "#" + pr)`: ~45% Neon `high`, ~45% Astra `high`, ~10% both (overlap sample). `--harness`/`--model`/`--effort` overrides for manual ad-hoc or backfill runs. Fall through to the other frontier model only on outage/limit, recording the fall-through.
- **Telemetry & spend:** Queue audit sessions with role `"auditing"` (with `agy` API-list token pricing as `quest advise` does) so audit spend is tracked separately from writing and reviewing in `quest usage`.
- **Wire schema (`src/core/audits.ts`):** Strict parser for `AuditRecord` containing PR identity, audited merge SHA, auditor (`harness`, `model`, `effort`, `session`), `plan` (`score: 0..10`, `rationale`, `authorModel?`), `decisions[]` (`summary`, `score: 0..10`, `actor`, `surfaced`, `pressuredByReviewer`, `shouldHaveAsked`, `rationale`), `findings[]` (`roundId?`, `findingIndex?`, `reviewer`, `score: 0..10`, `severity: "high" | "medium" | "low" | "noise"`, `rationale`), and `overall` (`score: 0..10`, `rationale`, `flagForCalibration: boolean`).

Tests: deterministic qualifying filter (100% non-trivial and unknown size/tier; ~20% known XS/S low/medium only) and auditor assignment (~45/45/10 overlap); concurrent batch runners acquire an atomic `(repo, pr, auditor)` claim before running the model and skip already-claimed or completed PRs, and retrying `POST /audits` is idempotent; strict `parseAudit` rejects out-of-range scores or extra fields; read-only sandbox test alongside `just review-sandbox` for both `agy` and `codex` audit invocations; `quest audit-pr` attributes spend under `auditing` and posts to a fake Kixel Quest endpoint.

## Waiting

- kixel-ai/kixel.quest: pins the schema-only `quest/core` commit adding `src/core/audits.ts` and `"auditing"` in `ROLES`, and deploys `POST /audits` (idempotent on `(repo, pr, auditor, mergeSha)`), `POST /audits/claim` (atomic lease claim before model execution), `GET /audits`, and R2 raw-log storage so `quest audit-pr` can post ratings and deduplicate batch runs safely across hosts without HTTP 400 rejections. Check that `kixel-ai/kixel.quest`'s `src/` routes `POST /audits`, `POST /audits/claim`, and `GET /audits` and includes `"auditing"` in `ROLES`.

## Required

- [Usage reviews](/quest/m0/telemetry/usage-reviews.md) - reads posted review rounds and findings across hosts for each audited PR

## Related

- [Historical Astra audit and model/effort ranking](/quest/m0/audit-pr-backfill.md) - runs `quest audit-pr` with Astra across past merged PRs
- [Decision and agreement telemetry](/quest/m0/telemetry/decisions.md) - correlates post-hoc audit scores with maintainer agreement rates
- [Rung-escalation A/B test](/quest/m0/rung-escalation-ab.md) - uses 0–10 audit scores to judge whether rung escalation improves decision quality
- [Routing evidence](/quest/m0/routing-evidence/README.md) - tracks model/effort quality per dollar
