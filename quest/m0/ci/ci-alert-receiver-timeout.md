# [XS] Separate receiver and Discord fallback timeouts in ci-alert

## Goal

Fix the flaky `TimeoutError` in `scripts/ci-alert.test.ts` (`"anything but an acknowledgement falls back to Discord, without the log or the token"`) by giving `deliver()` in `scripts/ci-alert.ts:148` an independent receiver timeout so shortening the receiver deadline in tests (or production) cannot starve the Discord fallback POST on a busy host.

Non-goals: raising the test's 100 ms receiver timeout, or changing alert eligibility rules (tracked in [ci-alert-timeouts-release-and-tags.md](/quest/m0/ci/ci-alert-timeouts-release-and-tags.md)).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` remaining-issues sweep): ✅ split the receiver deadline from the Discord fallback deadline in `scripts/ci-alert.ts:148` rather than raising the 100 ms test timeout (rejected: bumping the test timeout, which only hides the shared-deadline bug).

Implementation:

- **Independent deadlines (`scripts/ci-alert.ts:148`)**:
  - Update `deliver(alert, targets, ...)` so the receiver call (`refusal(...)`) takes its own deadline (e.g., an options object `{ receiverTimeout?: number; fallbackTimeout?: number }` or a separate parameter defaulting both to `30_000` ms) while the Discord fallback `post(...)` keeps its own 30 s default budget instead of reusing the shortened receiver timeout.
- **Tests (`scripts/ci-alert.test.ts`)**:
  - Update the `"hang"` fallback test to shorten only the receiver deadline (keeping 100 ms) while leaving the Discord fallback at the 30 s default, and add a focused test confirming a slow Discord webhook still times out against its own fallback budget when explicitly shortened.
- **Verification**: `just check` and `just test` (including `scripts/ci-alert.test.ts`).

## Closes

- [#2511](https://github.com/kixel-ai/quest/issues/2511)

## Related

- [Handle timeout cancellations, protected release branches, and tag Discord alerts in ci-alert.yml](/quest/m0/ci/ci-alert-timeouts-release-and-tags.md) - also edits `scripts/ci-alert.ts` and `scripts/ci-alert.test.ts`
