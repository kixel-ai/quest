# [M] Reprice incomplete sessions and auto-requeue on token-max upgrade

## Goal

Add `quest records flush --reprice-incomplete` to re-run `token-max` over local transcripts whose previously sent session records were incomplete (such as the 6,123 historical `$0` Codex sessions) and idempotently re-post them to ClickHouse, and automatically requeue previously sent `complete: false` sessions once whenever the host's `token-max` version changes so future model-rate updates recover automatically.

Non-goals: estimating missing token counts, repricing server-side in ClickHouse from stored token counts, changing subscription multipliers, or wiring structured `incompleteReason` fields (tracked in [incomplete-pricing-reason.md](/quest/m0/telemetry/incomplete-pricing-reason.md) pending upstream [kixel-ai/token-max#467](https://github.com/kixel-ai/token-max/issues/467)).

## Plan

Decided 2026-12-12 (maintainer): ✅ add `quest records flush --reprice-incomplete` and auto-requeue previously sent `complete: false` sessions once when the local `token-max` version changes (rejected: manual `--reprice-incomplete` only without automatic version-change requeue; server-side ClickHouse repricing duplicating `token-max` pricing tables).

ClickHouse's `sessions` table is a `ReplacingMergeTree(ingested_at)` keyed by `(harness, session)`, so resending a newly priced record replaces the `$0` / `complete = false` row cleanly.

Implementation notes:

- Persist a compact local index of sent sessions whose uploaded record had `complete: false` (keyed by `(url, harness, session)` with `start`, `root`, `origin`, `prefix`, and the `token-max --version` string that last priced them, pruned past the existing retention window).
- When `quest records flush --reprice-incomplete` runs, re-enqueue all tracked incomplete sessions (and optionally scan recent local transcripts via `token-max` for any incomplete sessions sent before the index existed, bounded by `--since`), rebuild their records with current `token-max`, and upload only records whose pricing changed or became complete (replacing them in ClickHouse).
- On normal `quest records flush`, compare current `token-max --version` against the recorded version on tracked incomplete sessions; when `token-max` has upgraded, automatically requeue those incomplete sessions once (updating their recorded `token-max` version afterward so a session that remains genuinely incomplete is not retried on every flush).
- Coordinate with open PR [sender-dedup-token-max](https://github.com/kixel-ai/quest/pull/1855) so repricing shares a single `token-max` invocation per destination.

Tests: unit and flush integration tests in `test/send.test.ts` verifying `--reprice-incomplete` re-uploads a previously `complete: false` session once `token-max` returns a complete price, a `token-max` version bump auto-requeues tracked incomplete sessions once and stops retrying when still incomplete, and already-complete sessions are untouched.

## Related

- [Preserve structured incomplete-pricing reasons from token-max](/quest/m0/telemetry/incomplete-pricing-reason.md) - surfaces why pricing failed once upstream [kixel-ai/token-max#467](https://github.com/kixel-ai/token-max/issues/467) lands
- [Deduplicate token-max runs in records sender](/quest/m0/telemetry/sender-dedup-token-max.md) - shared `token-max` invocation per destination
