# [M] Slim quest review status attestation, move ingest preflight async, and delete --carry

## Goal

Delete `quest review --carry` (`packages/cli/src/review-carry.ts` and status/CLI/skill plumbing; 1/11,943 runs in the last 30 days), move `requirePosting`'s synchronous Kixel Quest token and `/ingest/repositories` eligibility probe off the review gate into the async upload path, and replace the complex two-phase `unrecorded -> Kixel Quest post -> success` commit-status gating flow with a single direct GitHub commit-status POST plus asynchronous telemetry upload, halving GitHub status API writes and ensuring a Kixel Quest outage never blocks reviews or merges.

Non-goals: deleting `quest advise` (waiting on its Dec 24 A/B readout), removing two-seat cross-family review or tiebreaker, or removing external-contributor security-pass attestation.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` feature audit after checking ClickHouse production telemetry: 14-day GitHub quota peaked at 61.6% REST / 17.5% GraphQL with 0 exhaustions, `--carry` ran on 1 of 11,943 reviews [0.008%], and two-phase status makes 2 GitHub POSTs instead of 1):
- ✅ Delete `quest review --carry`, replace two-phase `unrecorded` commit-status gating with 1 direct GitHub commit-status POST + async telemetry upload (moving `requirePosting`'s Kixel Quest token and `/ingest/repositories` check off the synchronous review gate, superseding [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md)'s review-time eligibility preflight), and keep `quest advise` until its Dec 24 A/B readout (rejected: also deleting `quest advise` now; dropping `--carry` only; keeping review as-is).

Implementation notes:
- **Move Kixel Quest preflight off the synchronous review gate:** update `requirePosting` (`packages/cli/src/main.ts:2990-2993`, `packages/cli/src/review-record.ts:581,596,697,713`) so only GitHub PR validation stays synchronous before reviewers run, moving Kixel Quest token resolution and `GET /ingest/repositories` eligibility checks into the async queued upload path so an unreachable Kixel Quest server never blocks local review or commit-status attestation.
- **Direct 1-POST commit status + async telemetry:** simplify `packages/cli/src/review-record.ts` (1,133 LOC) so once a review round finishes, it posts the final `success` or `failure` `quest review` commit status to GitHub in one call, then queues/uploads the review run and outcomes to `packages/server` asynchronously (warning and leaving it for `quest records flush` retry on failure rather than setting a failing `unrecorded` status). Remove `, unrecorded`, `unrecordedOutcome`, and `review-unrecorded` status lines from `packages/core/src/github/review-trust.ts`, `packages/core/src/github/status.ts`, and `packages/cli/src/status.ts`.
- **Delete `--carry` and align skills/quests:** remove `--carry`, `packages/cli/src/review-carry.ts`, `, carried from <sha>` status parsing in `packages/core/src/github/review-trust.ts`, `test/review-carry.test.ts`, and `--carry` guidance in `assets/skills/iterate.md` and `assets/skills/review.md` (diff-identical auto-carry already handles clean rebases and base merges). Reconcile [review-decisions-parser.md](/quest/m1/review-decisions-parser.md) and [review-decision-gate.md](/quest/m1/review-decision-gate.md) (if still open when this lands) so the `, decisions` marker sits directly on the clean final status format with no `, unrecorded` or `--carry` expectations.
- Remove any remaining dual-backend `Forge` abstraction in `packages/core/src/core/forge.ts` / `packages/cli/src/forge.ts` left after [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md) so `quest status` and `quest wait` talk directly to GitHub.
- Verification: `just check` and `just test` pass.

## Required

- [Delete RISK.md and LLM risk classification](/quest/m1/delete-risk-classification.md) - simplifies commit-status attestation format first
- [Retire legacy Cloudflare Worker monolith](/quest/m0/visibility/retire-cf-worker.md) - removes `/forge` proxy and legacy Worker review-post path
- [Delete CLI host/cache metrics and replace sender daemon with one-shot quest records flush](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - ships `quest records flush` to drain queued review uploads during Kixel Quest outages
