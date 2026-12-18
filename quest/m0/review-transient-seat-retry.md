# [S] Retry a single transient reviewer crash or missing result once in-process in quest review

## Goal

Retry a single transient reviewer process crash or missing-result failure (`SeatFailure` crash/`noResult`, never policy refusals, cancellations, limits, logins, unsupported hosts, or repeated schema errors) once in-process inside `quest review` so exit 3 stays strictly for genuine outages worth parking, avoiding brittle stderr-parsing rules in `assets/skills/review.md`.

## Plan

Decided 2026-12-18 (maintainer, `/quest-import` of [#2204](https://github.com/kixel-ai/quest/issues/2204)):

- ✅ Implement a structural single in-process CLI retry inside `quest review` (rejected: adding brittle stderr-parsing retry prose in `assets/skills/review.md`, closing).

Implementation notes:

- In `packages/cli/src/review.ts`, classify transient process crashes and missing-result failures (`ReviewFailure` from abnormal exit/`noResult`, excluding `ProviderRefusal`, user abort/cancellation, `ReviewerUnavailableError` limits/logins/unsupported/unreachable, and deterministic `UnreviewedError`/schema parse failures) so an eligible seat retries at most once in-process on the same head before bubbling a `SeatFailure` / exit-3 `ReviewOutageError`.
- Keep existing rate-limit short retries independent so transient retry does not multiply rate-limit retries, and report clearly when the retry also fails without losing usage accounting or parking prematurely.
- Add tests in `test/review-retry.test.ts` covering: a transient seat crash/`noResult` that succeeds on the single in-process retry, a second consecutive crash that still fails with exit 3 when another model was passed over (or surfaces the failure cleanly), a non-retryable schema/`UnreviewedError` or `ProviderRefusal` that never retries, and an internally handled cooldown that does not multiply retries.

## Closes

- [#2204](https://github.com/kixel-ai/quest/issues/2204)

## Related

- [Replace runSeats abort-and-restart with live per-seat failover in quest review](/quest/m0/review-live-seat-failover.md) - sibling `quest review` seat-scheduling work
- [Distinguish Codex capacity and ambiguous RETRIED_429 errors from usage limits in quest review](/quest/m0/review-codex-capacity-classifier.md) - sibling `quest review` error-classifier work
