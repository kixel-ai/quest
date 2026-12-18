# [S] Distinguish Codex capacity and ambiguous RETRIED_429 errors from usage limits in quest review

## Goal

Extend Codex's turn-error classifier in `quest review` (backed by redacted fixtures from real failing post-#2187 turns) to distinguish explicit model-capacity errors (`"Selected model is at capacity"`, `server_is_overloaded`, etc.) and ambiguous gateway `RETRIED_429` errors from account usage limits and surface a safe reason/code instead of `usage limit; resets unknown`, while keeping PR #2187's existing short-retry bounds and no-double-retry behavior.

## Plan

Decided 2026-12-18 (maintainer, `/quest-import` of [#2218](https://github.com/kixel-ai/quest/issues/2218)):

- ✅ Scope strictly to reporting and classifier accuracy while preserving PR [#2187](https://github.com/kixel-ai/quest/pull/2187)'s existing short-retry bounds and no-double-retry rule (rejected: adding in-process backoff retry on capacity errors without `Retry-After`, closing).

Implementation notes:

- Capture redacted fixtures from real failing post-[#2187](https://github.com/kixel-ai/quest/pull/2187) Codex turns (including structured error codes/messages and `Reconnecting...` markers).
- Extend `packages/cli/src/limit.ts` and the Codex reader/failure path in `packages/cli/src/review.ts` (`reader(route)`, `failure`, `ReviewerUnavailableError` / `ReviewLimitError`) to classify explicit model-capacity/overload errors (`"Selected model is at capacity"`, `server_is_overloaded`, etc.) and ambiguous gateway `RETRIED_429` errors separately from account usage limits, surfacing a concise, credential-safe reason/code instead of `codex hit its usage limit; resets unknown`.
- Keep explicit TPM `Retry-After` short retries, no-double-retry after Codex reconnects, credential/401 precedence, required-seat outage aggregation, and telemetry skip reasons intact.
- Add unit tests in `test/review-retry.test.ts` (or adjacent review tests) covering capacity without a reset, explicit TPM with `Retry-After`, already-retried 429, true usage quota with and without reset, and credential refusal.

## Closes

- [#2218](https://github.com/kixel-ai/quest/issues/2218)

## Related

- [Replace runSeats abort-and-restart with live per-seat failover in quest review](/quest/m0/review-live-seat-failover.md) - sibling `quest review` resiliency work
- [Retry a single transient reviewer crash or missing result once in-process in quest review](/quest/m0/review-transient-seat-retry.md) - sibling `quest review` resiliency work
