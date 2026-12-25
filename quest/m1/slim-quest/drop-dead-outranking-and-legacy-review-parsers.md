# [S] Delete dead weaker-model outranking, implementer.ts, legacy review-body parsers, and unused exports

## Goal

Cut ~1,850 LoC of provably dead code from the CLI and core: remove the dead `weaker()`/`outrankable()`/`knownWriters()`/`implementer.ts` chain (no model in `REVIEWS` has been outrankable since `claude-sonnet-5-5` was removed), drop legacy PR-body `## Review` markdown parsers (`parseReview`, `reviewSessions`, `parseCounts`, `severityText`, `findingsText`), and clean up zero-caller exports across `packages/*/src`.

Non-goals: retiring `quest writer` / `WRITER_EXPERIMENTS` (kept for future writer A/B cohorts), changing `server-skew` wire fields (`planAdvice`, `classifying`, `BREAKER_VERDICTS`, `WorkerReviewUpload`), or duplicating [kixel-ai/quest#2454](https://github.com/kixel-ai/quest/pull/2454) (which retired only the `quest implementer` CLI command while retaining `implementer.ts` for `knownWriters`).

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan` CLI deletion diet): ✅ delete the dead `weaker`/`outrankable`/`knownWriters`/`implementer.ts` chain, legacy PR-body `## Review` parsers, and zero-caller exports while keeping `quest writer`, `WRITER_EXPERIMENTS`, and `server-skew` wire fields intact (rejected: retiring `quest writer` / `WRITER_EXPERIMENTS` too; keeping `weaker`/`knownWriters` speculatively for a future weaker reviewer).

Implementation:

- **Remove dead outranking & `implementer.ts` chain**:
  - Delete `weaker`, `outrankable`, `unfit` from `packages/cli/src/review/models.ts` (`:57-71`), remove `--exclude-model`, `writers`, `knownWriters`, and `--claude-session` from `packages/cli/src/commands/review.ts`, `packages/cli/src/review/review.ts` (`:204-210`), `packages/cli/src/review/lineup.ts` (`:20-31`), and `packages/cli/src/pr/writers.ts` (keeping `readPullWriters`, `pullWriters`, and `iterateEntry` for `quest writer`).
  - Delete `packages/cli/src/telemetry/implementer.ts` completely (once `knownWriters` is gone, `implementer.ts` has zero callers after [kixel-ai/quest#2454](https://github.com/kixel-ai/quest/pull/2454)) and drop `quest review` and `quest implementer` from `claudeRoute` / `sessionCalls` in `packages/cli/src/quest/hooks.ts` (`:724-775`, updated in [kixel-ai/quest#2450](https://github.com/kixel-ai/quest/pull/2450)) so `--claude-session` hook rewriting applies strictly to `quest records route`.
- **Remove legacy PR-body `## Review` parsers**:
  - Delete `Counts`, `severityText`, `findingsText`, `ReviewSummary`, `reviewSessions`, `parseReview`, and `parseCounts` from `packages/cli/src/review/record.ts` (`:71-228`).
  - Drop their two legacy callers: `packages/cli/src/telemetry/breakage.ts:11` (send `reviewers: []`; ClickHouse `review_runs` already records culprit reviewers) and `packages/cli/src/telemetry/sessions.ts:756` (drop PR-body session scraping; `review_runs` and queued pins already identify reviewers).
- **Prune dead exports**:
  - Remove or unexport zero-caller exports across `packages/{cli,core,github,protocol,cache,server}/src` (such as `readLog`/`readDays` in `packages/cli/src/pr/waits.ts:101-120`, `coveredOnly` in `host-logs.ts:211`, `sharedShellEnvironment` in `task-cache.ts:992`, `sameEntry` in `models.ts:149`), keeping every export used by tests, `packages/server`, or `server-skew`.
- **Tests & docs**:
  - Delete `packages/cli/test/implementer.test.ts` (if still present) and `packages/cli/test/review-body.ts`; remove `knownWriters` / `parseReview` / `--exclude-model` tests from `writers.test.ts`, `sessions.test.ts`, `tests/e2e/writers.test.ts`, and `docs/review.md`.
  - Verification: `just check`, `just test`, and `server-skew` pass.
