# [L] Manual post-hoc frontier PR audits (0–10 ratings)

## Goal

Add a manual, read-only `quest audit-pr` command (distinct from `quest audit`, which prints shipped repository audit definitions) that audits merged PRs after the fact using one frontier auditor per PR from a fixed audit ladder — `gpt-6.2-astra` (`high` via `codex`), then `gemini-4-neon` (`medium` via `agy`), then `claude-fable-5-2` (`medium` via `claude`), with 25% of PRs skipping Astra as an exploration arm — and posts structured, attributed 0–10 ratings to Kixel Quest's immutable R2 raw log via `quest/core`'s `AuditRecord` schema ([Consolidated calibration wire schemas](/quest/m0/telemetry/calibration-schemas.md)):

- **Original quest plan quality (0–10):** was the plan clear, well-scoped, and accurate, or did an underspecified/bad plan force the writer to guess?
- **Every decision made (0–10 each):** attributed to the writer, reviewer, advisor, or coordinator (model, effort, arm), recording whether the decision was good, whether it was pressured by a reviewer, whether it was surfaced for approval or hidden, and whether it should have asked the maintainer.
- **Every review finding (0–10 each + calibrated severity):** attributed to the reviewer seat (model, effort, level), re-classifying each finding's true severity (`high` | `medium` | `low` | `noise`) alongside a 0–10 quality score so reviewer severity calibration and low-value noise/slop are measured directly.
- **Missed findings and code recommendations:** any real bugs, security/API defects, or concrete improvements the original review missed (`missedFindings[]` and `recommendations[]`), so audits simultaneously measure model quality and surface actionable fixes.
- **Overall merge readiness (0–10):** whether the PR should have landed as-is, needed rework, or missed issues later seen in `## Caused by`.

Supports auditing one named PR (`quest audit-pr <pr>`), a sampled batch of unaudited qualifying merged PRs (`quest audit-pr --since <date>`: 100% of `M`/`L`/`XL`, high-risk, 3+-round, decision-bearing, or unknown-size/tier PRs + deterministic 20% sample of known `XS`/`S` low/medium PRs), or an unsampled full batch (`quest audit-pr --since <date> --all`, optionally filtered by `--size <list>` for per-size effort runs as used by [Historical Astra audit and model/effort ranking](/quest/m0/audit-pr-backfill.md)). Deduplicates single-operator batch runs by re-reading `GET /audits` immediately before each PR — under automatic auditor selection, skipping any PR that already has an audit from any auditor; under explicit `--harness`/`--model` selection, skipping only when that requested auditor already has a record for the merge SHA and leaving the PR pending (no silent fallback) if that requested auditor is unavailable — and posts idempotently to `POST /audits` keyed on `(repo, pr, auditor, mergeSha)`.

Non-goals: an automated background host poller/daemon (kept manual for now until calibration proves its value; automating host execution is a future follow-up in `kixel-ai/dotfiles`); distributed cross-host claim leases (`POST /audits/claim`); blocking merges on audit scores; synthetic throwaway evals (this audits real merged production PRs).

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan` raising the bar + adopting Fable's `quest advise` review on PR #1003):

- Coverage? ✅ 100% of non-trivial merged PRs (`M`/`L`/`XL`, any high-risk PR, any PR with 3+ review rounds, stall escalation, or recorded decisions, plus unknown size/tier) + deterministic 20% random sample of known `XS`/`S` low/medium PRs in default `--since` mode, plus `--all` to audit every PR in a window without sampling (rejected: 100% of every merged PR in default mode; weekly hand-run batch only; pre-merge audit gate).
- Concurrency & dedupe? ✅ Single-operator manual command: dedupe by re-reading `GET /audits` immediately before each PR's model run plus idempotent `POST /audits` keyed on `(repo, pr, auditor, mergeSha)`, accepting a bounded double-spend if the maintainer accidentally overlaps two hosts (rejected: `POST /audits/claim` distributed leases; lease renewal and ownership fencing tokens).
- Auditor models & blinding? ✅ (Auditor models replaced below; blinding stands.) Alternate `gemini-4-neon` (`high` via `agy`) and `gpt-6.2-astra` (`high` via `codex`), with a ~10% overlap sample audited by both, plus `--harness`/`--model`/`--effort` overrides (used by [Historical Astra audit and model/effort ranking](/quest/m0/audit-pr-backfill.md)). Blind writer and reviewer model names inside the audit bundle so Neon and Astra do not grade their own vendors knowingly, while preserving full model/effort/arm attribution in the stored `AuditRecord` (rejected: Neon-only with Astra fallback; unblinded model names in the audit prompt).
- Execution mode? ✅ Manual `quest audit-pr` CLI command for now ("Let's keep it manual for right now"), posting structured 0–10 records to Kixel Quest's R2 raw log (rejected: always-on host polling daemon now; post-merge merge-queue hook).
- Missed findings & storage? ✅ Record `missedFindings[]` and `recommendations[]` alongside plan/decision/finding scores in `AuditRecord` (`quest/core` schema consolidated in [calibration-schemas.md](/quest/m0/telemetry/calibration-schemas.md)); Kixel Quest surfaces low-scoring PRs (e.g., any plan or decision `< 6`, or an unflagged consequential decision) in its inbox/digest for maintainer calibration review, and the maintainer's agree/disagree responses anchor auditor validity.

Decided 2026-11-28 (maintainer, `/quest-run`), replacing the Neon/Astra alternation and the ~10% overlap above:

- Audit ladder? ✅ One auditor per PR at every level: Astra `high`, then Neon `medium`, then Fable `medium`, Codex first as the vendor preference for audits, with Neon and Fable at the same effort and Codex one step higher (rejected: alternating Neon and Astra with a ~10% overlap; Astra only; a Fable overlap sample).
- Availability? ✅ Under automatic selection the ladder falls through a model that isn't installed, is logged out, or is at its usage limit, records the skip in the report and the `AuditRecord`, and fails as an outage only when no model can run (rejected: waiting on usage limits for audits). Explicit `--harness`/`--model` selection still never falls through.
- Exploration? ✅ 25% of PRs skip Astra, decided once per PR from a hash so a rerun picks the same auditor, and telemetry records it as an arm (rejected: skipping only on reviews; skipping on reviews, advice, and audits but not writers).

Recommended, for the implementer to confirm:

- **Command naming:** Keep `quest audit-pr` and explicitly distinguish it in `--help` and README from `quest audit` (shipped repository audit definitions under `assets/audits/`).
- **Read-only runner:** Reuse `quest advise`'s read-only `agy` and `codex` runners (`src/cli/review.ts` / `src/cli/advise.ts`) against an isolated export of the merged commit and its parent diff, with strict deny rules (no edits, no shell, no network, no reads outside the export).
- **Blinded audit bundle inputs:** For each merged PR, gather:
  - the original quest file as of the PR's base commit (if a quest branch);
  - the merged diff (`merge^1..merge`);
  - the PR body, comments, and `## Decisions` / `## Waiting` (stripping writer/reviewer model/vendor strings from the text shown to the auditor while retaining exact attribution metadata outside the prompt to attach to the output);
  - every review round, finding (with body/rationale), and low-severity note from Kixel Quest's posted review runs (via [Usage reviews](/quest/m0/telemetry/usage-reviews.md)) enriched from local `.git/quest/review/` across hosts whenever available (including post-post PRs from before `body`/`notes` were added to `PostedRound`), anonymized as `Seat A`, `Seat B`, `Seat C` inside the prompt. Whenever *any* expected review round on the PR is missing or lacks full finding bodies or low-severity notes, mark `evidenceComplete: false` on the `AuditRecord`: treat PR-wide missed-finding metrics as unknown/excluded (so a defect raised in an unrecovered low note is never miscounted as missed by the original review), while keeping per-finding quality scores only for individual rounds whose own evidence is complete;
  - any later PRs naming this PR under `## Caused by` (as ground-truth escapes).
- **Deterministic sampling, `--all`, `--size`, & auditor assignment:**
  - Qualifying check (default `--since`): if `size` is known `XS` or `S` AND `tier` is known `low` or `medium` AND `rounds < 3` AND not stalled AND no recorded decisions/accepts, sample deterministically with `sha256("audit-sample:" + repo + "#" + pr)` mod 100 < 20; every other merged PR (including unknown size or unknown tier) qualifies 100%. With `--all`, every merged PR in the `--since` window qualifies. `--size <XS,S,M,L,XL,unknown>` narrows any batch to the listed sizes so multi-pass runs (such as Astra `high` on `M,L,XL,unknown` and Astra `medium` on `XS,S`) never collide.
  - Auditor selection & fallback: read the audit ladder and the 25% skip from the shared fallthrough and skip helpers [Add Neon, Astra, and Fable to top review rungs](/quest/m0/review-third-seat.md) builds, hashing `repo + "#" + pr` with the audit ladder's own salt so the arm is independent of the PR's review and writer arms. A skip-arm PR never runs Astra, so the arm stays clean, and records its arm on the `AuditRecord`. `--harness`/`--model`/`--effort` overrides for manual ad-hoc or backfill runs. Under **explicit** `--harness`/`--model` selection, never fall back to another model on outage/limit: leave the PR pending (skip/fail for retry) so an explicit backfill never silently pays for a different auditor. Under **automatic** selection, fall through the ladder on outage/limit, recording the fall-through (`fellBack`).
  - Deduplication: in batch mode (`--since`, with or without `--all`), re-read `GET /audits` immediately before invoking the frontier model for each PR unless `--force` is passed:
    - Under **automatic** auditor selection (no `--harness`/`--model` override), skip any PR that already has a stored audit for its `mergeSha` from **any** auditor, so default runs never re-audit Astra-backfilled PRs or duplicate a fallback auditor.
    - Under **explicit** auditor selection (`--harness`/`--model`, such as the Astra backfill), skip only if **that requested auditor** already has a stored audit for `mergeSha`, so an earlier Neon audit never leaves a gap in an explicit Astra backfill and a paused/resumed backfill skips already-completed Astra PRs; if that requested auditor is unavailable, leave the PR pending rather than falling back.
    - `POST /audits` remains idempotent on `(repo, pr, auditor, mergeSha)`.
- **Validity & calibration metrics (`quest usage` readout):**
  - Record `rulesVersion` (prompt/rules git blob or version tag active at merge) and `auditPromptVersion` on every `AuditRecord`.
  - Report: same-vendor score delta (comparing auditor scores on same-vendor vs. other-vendor writers/reviewers despite blinding), a small test–retest repeat sample (e.g., 2% re-audited by the same model), audit overall score vs. 7-day escapes, each auditor's score distribution by skip arm (the arms split PRs at random, so the comparison needs no same-PR overlap), and maintainer agree/disagree anchor rate on surfaced low-scoring audits.
- **Telemetry & spend:** Queue audit sessions with role `"auditing"` (with `agy` API-list token pricing as `quest advise` does) so audit spend is tracked separately from writing and reviewing in `quest usage`.

Tests: deterministic qualifying filter (100% non-trivial and unknown size/tier; ~20% known XS/S low/medium only; 100% under `--all`; `--size` filters cleanly for per-size effort passes) and auditor assignment (Astra first, ~25% of PRs skipping it stably across reruns, falling through to Neon then Fable when a model can't run and recording the fall-through); blinded audit bundle strips writer/reviewer model names before prompting while re-attaching exact attribution to the posted `AuditRecord`; when any expected round on a PR lacks low-severity notes or finding bodies, `evidenceComplete` is `false` and PR-wide missed-finding metrics treat the PR as unknown while complete individual rounds keep per-finding quality scores; automatic batch mode skips any PR already audited by any auditor; explicit `--model`/`--harness` batch mode skips only when that requested auditor already has a record for `mergeSha` and leaves the PR pending (no silent fallback) if the requested auditor is unavailable; retrying `POST /audits` is idempotent; read-only sandbox test alongside `just review-sandbox` for both `agy` and `codex` audit invocations; `quest audit-pr` attributes spend under `auditing` and records `missedFindings[]`, `recommendations[]`, `rulesVersion`, and `auditPromptVersion`.

## Waiting

- kixel-ai/kixel.quest: pins the consolidated `quest/core` commit from [Consolidated calibration wire schemas](/quest/m0/telemetry/calibration-schemas.md) and deploys `POST /audits` (idempotent on `(repo, pr, auditor, mergeSha)`), `GET /audits`, `"auditing"` in `ROLES`, and R2 raw-log storage. Check that `kixel-ai/kixel.quest`'s `src/` routes `POST /audits` and `GET /audits` and includes `"auditing"` in `ROLES`.

## Required

- [Consolidated calibration wire schemas](/quest/m0/telemetry/calibration-schemas.md) - defines `AuditRecord` and `"auditing"` in `quest/core`
- [Usage reviews](/quest/m0/telemetry/usage-reviews.md) - reads posted review rounds and findings across hosts for each audited PR
- [Add Neon, Astra, and Fable to top review rungs](/quest/m0/review-third-seat.md) - builds the shared ladder fallthrough and 25% skip the audit ladder reuses

## Related

- [Historical Astra audit and model/effort ranking](/quest/m0/audit-pr-backfill.md) - runs `quest audit-pr --all` with Astra across the last 14 days of merged PRs
- [Decision and maintainer-agreement telemetry](/quest/m0/telemetry/decisions.md) - correlates post-hoc audit scores with maintainer agreement rates
- [Level-escalation A/B test](/quest/m0/rung-escalation-ab.md) - uses 0–10 audit scores to judge whether level escalation improves decision quality
- [Routing evidence](/quest/m0/routing-evidence/README.md) - tracks model/effort quality per dollar
