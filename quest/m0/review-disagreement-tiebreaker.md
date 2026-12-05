# [M] Round 2+ anonymized peer cross-check and scoped Neon/Fable tiebreaker

## Goal

On Round 2+ of `quest review`, whenever a blocking finding is held open by only one of the two cross-family seats, `quest review` runs an anonymized cross-check on the other seat (with an anti-sycophancy rubric requiring concrete code evidence). Findings both seats agree on stay open in the union; findings the other seat refutes go to a scoped advisor tiebreaker (`Neon` then `Fable`, no `Astra`; `high` effort on `L`–`XXL`, `medium` on `XXS`–`M`; exit 3 outage if neither can run). The tiebreaker rules per disputed finding (`uphold` or `dismiss`, plus an optional `redesign` flag): `dismiss` on `medium` (non-irreversible-loss) findings automatically closes them as `refuted` so the head can pass, while `high` / irreversible-loss findings and `redesign` flags hand back to the maintainer with the ruling attached.

Non-goals: running peer cross-checks or tiebreakers on Round 1 (Round 1 stays strictly independent and fast); replacing manual `/quest-advice` (`quest advise` stays on-demand with `Neon → Fable → Astra`); stepping stalled PRs up `+1` level on the review ladder (replaced by this tiebreaker).

## Plan

Decided 2026-12-05 (maintainer, `/quest-plan` after the 5-host audit showed 43.6% of Sol+Opus Round 2+ heads and 95.1% of single-seat Round-3 blockers were Sol blocking alone after Opus passed, while Neon achieved 96% manual adoption and 0% escapes on `accept` verdicts):

- **When does cross-check + tiebreaker run?** ✅ **Round 2+ only**, and **only when reviewers refute each other** on a finding held by one seat (rejected: Round-1 cross-check, which slows down valid R1 fixes where 72% of Sol-only findings are fixed and risks exhausting Neon's Antigravity quota; running tiebreaker on every lone finding without cross-check).
- **Tiebreaker model ladder & effort?** ✅ **`Neon → Fable` only (no `Astra`)**, at **`high` effort on `L`, `XL`, `XXL`** and **`medium` effort on `XXS`, `XS`, `S`, `M`** (rejected: including Astra, which had 17.4m median latency and 33% misled in [kixel-ai/quest#1000](https://github.com/kixel-ai/quest/pull/1000); `high` on all levels; Neon only with no Fable fallback).
- **Outage behavior when both Neon and Fable are unavailable?** ✅ **Fail as an outage (exit 3)** so no disputed finding proceeds without a tiebreaker (rejected: leaving disputed findings open without outage).
- **Tiebreaker authority?** ✅ Scoped per-finding verdict (`uphold` / `dismiss`, plus optional `redesign` flag when the approach itself is broken, never generating 2–3 open-ended rewrites like `quest advise`):
  - `dismiss` on a `medium` finding that is not irreversible loss **automatically closes that finding as `refuted`** (preserving the seat's raw finding and raw score in state/telemetry for calibration) so the head can pass if no other blocking findings remain.
  - `high` findings, irreversible-loss findings, and any `redesign` flag **hand back to the maintainer** with the tiebreaker's ruling and rationale surfaced (rejected: auto-dismissing `high` findings; advisory-only).
- **Replace `+1` level step-up?** ✅ This Round 2+ cross-check and tiebreaker replaces the `+1` level step-up arbitration previously planned in [quest/m0/advise-stop.md](/quest/m0/advise-stop.md) and deletes [quest/m1/rung-escalation-ab.md](https://github.com/kixel-ai/quest/blob/0f616d621f/quest/m1/rung-escalation-ab.md).

This decision authorizes updating `assets/skills/review.md`, `assets/skills/iterate.md`, and `README.md` to describe the Round 2+ cross-check, tiebreaker output, and `redesign` / `high`-dispute hand-back.

Agent's choices, for the implementer to revisit:

- **Identifying single-seat findings on Round 2+:** After both seats finish Round `R >= 2` on the current head, match findings across the two seats by same file within 10 lines (as [quest/m1/model-check.md](/quest/m1/model-check.md#frozen-reviewer-readout) validated). Findings matched on both seats are already agreed and stay open without cross-check. Any finding present on only one seat enters cross-check (even when the other seat scored clean with 0 findings).
- **Anonymized cross-check turn:** For each seat that has peer-only findings to examine, run one fresh read-only turn (`ask`) on the other seat's model/effort (stripped of all model/harness names and scores), passing `<shared-review-rules>`, `<review-rules>`, the diff, the peer's finding(s), and any writer `--responses` for those findings. Prompt with an explicit anti-sycophancy rule: judge each finding strictly against `REVIEW.md` and cite `path:line` or concrete behavior; return a strict JSON schema `{ rulings: [{ id, verdict: "agree" | "refute", reason }] }`. Run the two cross-checks in parallel if both seats have unique findings.
- **Scoped tiebreaker call (`TIEBREAKER` ladder):** Collect all findings where the cross-checking seat answered `"refute"`. If none exist, skip the tiebreaker completely. Otherwise run one read-only `ask` turn on `[neon(effort), fable(effort)]` (`effort = L/XL/XXL ? "high" : "medium"`, with `failover: true`, reusing `advise.ts`'s `agy` runner and `advising` session queuing / untracked token pricing; no 25% exploration skip on tiebreaker unless separately decided, or honor `explores("tiebreaker", ...)` only when both can run). Give it the diff, `REVIEW.md`, the base quest, each disputed finding, the raising seat's argument, the cross-checking seat's refutation, and any writer response, all anonymized. Require a strict JSON schema: `{ rulings: [{ id, verdict: "uphold" | "dismiss", irreversible: boolean, reason }], redesign: { needed: boolean, reason: string } }`.
- **Applying rulings & checkpoint interaction:**
  - A `"dismiss"` ruling on a `medium` finding with `irreversible: false` closes that finding as `refuted` (appended to the branch's `past` list so later rounds never re-raise it, and omitted from the gating open-findings count while keeping the seat's raw finding and raw score intact for calibration). If zero gating findings remain and `redesign.needed` is false, the round passes (`next done`)!
  - A `"dismiss"` on a `high` finding or `irreversible: true` finding does not auto-close it; print the tiebreaker's ruling clearly and hand back (`next decide` / lock checkpoint per [local checkpoint enforcement](/quest/m0/review-checkpoint-enforce.md)).
  - An `"uphold"` ruling keeps the finding open as normal.
  - When `redesign.needed` is true, print the tiebreaker's redesign note and trigger `next decide` immediately (locking the checkpoint so the agent hands back instead of patching further).
  - Queue every tiebreaker session to the record sender with `role: "advising"` (and `agy` `untracked` pricing) and persist tiebreaker rulings in the branch's local review state so `quest review` reports them cleanly and [dispute rulings](/quest/m0/telemetry/dispute-rulings.md) can read them once ClickHouse ingest rolls out.

Tests: Round 1 runs neither cross-check nor tiebreaker; Round 2+ skips cross-check when both seats are clean or every finding overlaps within 10 lines; anonymized cross-check omits model/harness names and sends only `"refute"` findings to the tiebreaker; `M` runs `Neon medium -> Fable medium`, `L` runs `Neon high -> Fable high`, and `Astra` is never called; when both Neon and Fable are unavailable, `quest review` exits 3 as an outage; tiebreaker `"dismiss"` on a `medium` non-irreversible finding closes it as `refuted` and allows a clean pass while preserving raw seat findings/scores and adding it to `past`; tiebreaker `"dismiss"` on a `high` or `irreversible: true` finding, or `redesign.needed: true`, keeps the head gated and hands back (`next decide`); tiebreaker sessions are queued as `advising` with `agy` untracked token usage.

## Required

- [Two cross-family review seats on every level with symmetric rung exploration](/quest/m0/review-two-seats-explore.md) - guarantees every level has 2 cross-family seats to cross-check
- [Enforce local Round-3 review checkpoints and accept attestation](/quest/m0/review-checkpoint-enforce.md) - hands back locked checkpoints on `high` disputes and `redesign` flags

## Related

- [Cross-host score-progress stall detection](/quest/m0/advise-stop.md) - persists tiebreaker dispute outcomes across hosts via ClickHouse
- [Dispute ruling telemetry](/quest/m0/telemetry/dispute-rulings.md) - reports per-seat dispute win rates from tiebreaker rulings and attested `--accept`
