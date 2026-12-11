# [M] Slim quest review status attestation and delete --carry

## Goal

Delete `quest review --carry` (`packages/cli/src/review-carry.ts` and status/CLI plumbing; 1/11,943 runs in the last 30 days) and replace the complex two-phase `unrecorded -> Kixel Quest post -> success` commit-status gating flow with a single direct GitHub commit-status POST plus asynchronous telemetry upload, halving GitHub status API writes and ensuring a Kixel Quest outage never blocks merges.

Non-goals: deleting `quest advise` (waiting on its Dec 24 A/B readout), removing two-seat cross-family review or tiebreaker, or removing external-contributor security-pass attestation.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` feature audit after checking ClickHouse production telemetry: 14-day GitHub quota peaked at 61.6% REST / 17.5% GraphQL with 0 exhaustions, `--carry` ran on 1 of 11,943 reviews [0.008%], and two-phase status makes 2 GitHub POSTs instead of 1):
- ✅ Delete `quest review --carry`, replace two-phase `unrecorded` commit-status gating with 1 direct GitHub commit-status POST + async telemetry upload, and keep `quest advise` until its Dec 24 A/B readout (rejected: also deleting `quest advise` now; dropping `--carry` only; keeping review as-is).

Implementation notes:
- Remove `--carry` flag, `packages/cli/src/review-carry.ts`, `, carried from <sha>` status parsing in `packages/core/src/github/review-trust.ts`, and `test/review-carry.test.ts` (diff-identical auto-carry already handles clean rebases and base merges).
- Simplify `packages/cli/src/review-record.ts` (1,133 LOC): once a review round finishes, post the final `success` or `failure` `quest review` commit status to GitHub in one call, then upload the review run and outcomes to `packages/server` asynchronously (warning on failure and queuing for `quest records` retry rather than leaving a failing `unrecorded` status on GitHub).
- Remove `, unrecorded`, `unrecordedOutcome`, and `review-unrecorded` status lines from `packages/core/src/github/review-trust.ts`, `packages/core/src/github/status.ts`, and `packages/cli/src/status.ts`.
- Remove any remaining dual-backend `Forge` abstraction in `packages/core/src/core/forge.ts` / `packages/cli/src/forge.ts` left after [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md) so `quest status` and `quest wait` talk directly to GitHub.
- Verification: `just check` and `just test` pass.

## Required

- [Delete RISK.md and LLM risk classification](/quest/m1/delete-risk-classification.md) - simplifies commit-status attestation format first
- [Retire legacy Cloudflare Worker monolith](/quest/m0/visibility/retire-cf-worker.md) - removes `/forge` proxy and legacy Worker review-post path
