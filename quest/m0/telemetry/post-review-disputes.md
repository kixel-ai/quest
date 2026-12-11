# [S] Post review disputes, finding bodies, and round notes to Kixel Quest

## Goal

Update `packages/cli/src/review-record.ts` and `packages/cli/src/review.ts` so every `quest review` round posts its `disputes` (peer refutations, Round 1+ tiebreaker rulings/models from [kixel-ai/quest#1499](https://github.com/kixel-ai/quest/pull/1499) and [kixel-ai/quest#1715](https://github.com/kixel-ai/quest/pull/1715), and writer responses through the `PostedDispute` wire shape stored by [ingest](https://github.com/kixel-ai/quest/pull/1507)), finding `body` text, and low-severity round `notes` to Kixel Quest's `/reviews` ingest—unblocking Grafana's post-dismissal escape panel, [dispute ruling telemetry](/quest/m0/telemetry/dispute-rulings.md), [tiebreaker v3 audit](/quest/m1/tiebreaker-v3-audit.md), and [cross-host stall detection](/quest/m1/review-cross-host-stalls.md).

Non-goals: cross-host score-progress stall tracking, monotonic level floor, or `quest usage` score drift (split into [review-cross-host-stalls.md](/quest/m1/review-cross-host-stalls.md)); fields already posted by `reviewRun()` (`rulesVersion`, `level`, `score`, `rationale`); or changing `PostedDispute` fields beyond populating `PostedRuling.closed` from [tiebreaker-escapes-closed-flag.md](/quest/m0/telemetry/tiebreaker-escapes-closed-flag.md).

## Plan

Split 2026-12-10 (maintainer, `/quest-plan` backlog audit) from the former `quest/m0/advise-stop-sender.md`: ✅ split `[S]` posting of `disputes`, finding `body`, and round `notes` from `[M]` cross-host checkpoint/stall tracking so Grafana's post-dismissal escape panel, `dispute-rulings.md`, and `tiebreaker-v3-audit.md` unblock immediately without carrying cross-host stall-policy changes (rejected: keeping all five concerns bundled in one quest).

The server ingest and schema changes already landed ([kixel-ai/quest#1507](https://github.com/kixel-ai/quest/pull/1507)) and were verified deployed 2026-12-08 to store and read back `level`, `disputes`, `rulesVersion`, finding `body`, round `notes`, and same-upload `"refuted"` outcomes ([kixel-ai/quest#1707](https://github.com/kixel-ai/quest/pull/1707)). `reviewRun()` in `packages/cli/src/review-record.ts` already sends `rulesVersion`, `level`, `score`, and `rationale`; only `finding.body`, `round.notes`, and `disputes` remain unsent.

Implementation notes:

- Wire `finding.body`, `round.notes`, and `disputes` (carrying peer refutations, tiebreaker rulings/models with `closed` populated unconditionally from `ruled()` in `packages/cli/src/tiebreak.ts:321-339`, and writer responses in `PostedDispute`) from `packages/cli/src/review.ts` through `reviewRun()` in `packages/cli/src/review-record.ts`, removing `"closed"` from `Unsent.reviews` in `packages/server/test/wire.ts` so every posted dispute carries `closed` from the first upload.
- Ensure same-upload `"refuted"` outcomes and Round 1+ tiebreaker dismissals/upholds round-trip cleanly through `packages/cli/src/posted-reviews.ts` and ClickHouse's `ui_tiebreaker_escapes` / `review_runs` views.

Tests: unit and round-trip tests in `test/review-record.test.ts` and `test/review-tiebreak.test.ts` verifying `PostedDispute` entries (peer refutations, tiebreaker rulings/models with `closed: true` vs `closed: false`, writer responses), finding `body`, and round `notes` are emitted on `/reviews`, accepted by `packages/server`, and read back via `posted-reviews.ts`.

## Waiting

- Maintainer (action): deploy `packages/server` after [tiebreaker-escapes-closed-flag.md](/quest/m0/telemetry/tiebreaker-escapes-closed-flag.md) merges so live `/reviews` ingest accepts `PostedRuling.closed` before the CLI starts emitting disputes (verify the deployed server's pinned quest revision includes that schema change, or run `QUEST_BASE=<deployed-sha> bun run packages/server/scripts/check-skew.ts` from this sender branch after removing `"closed"` from `Unsent.reviews`).

## Required

- [Record closed boolean on PostedRuling so ui_tiebreaker_escapes counts only closed dismissals](/quest/m0/telemetry/tiebreaker-escapes-closed-flag.md) - adds `PostedRuling.closed` to the server parser and `ui_tiebreaker_escapes` before the CLI emits its first dispute

## Related

- [Cross-host review checkpoint and stall tracking](/quest/m1/review-cross-host-stalls.md) - sibling quest split from `advise-stop-sender.md`
