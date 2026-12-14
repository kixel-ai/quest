# [S] Emit auto-merge mode and Ask-first review metadata from CLI

## Goal

Add `quest merge --auto` (default `manual`), emit best-effort merge-mode provenance plus `ReviewRun` `Ask first` metadata and `checkpoint` holds from `packages/cli`, remove those fields from `Unsent`/`Unemitted`/`Unposted` in `packages/server/test/wire.ts`, and update `assets/AGENTS.md` and `assets/skills/merge.md` so coordinators pass `--auto` when auto-merging.

Non-goals: changing server schema or dashboard queries (owned by [auto-merge-outcomes.md](/quest/m1/insight/auto-merge-outcomes.md)) or blocking `quest merge` when offline or unconfigured for telemetry.

## Plan

Decided 2026-12-14 (maintainer, `/quest-run` from pre-start `quest advise` on [auto-merge-outcomes.md](/quest/m1/insight/auto-merge-outcomes.md)): ✅ split CLI emitters, `quest merge --auto`, and authorized skill/guide edits into this follow-up quest gated on server deploy to satisfy `server-skew` (rejected: implementing server and CLI in one quest; dropping the quest).

- **Merge-mode provenance (`packages/cli`):** add `--auto` to `quest merge` (default `manual`) and emit a best-effort queued/flushed pick record keyed by `(repository_id, number, head_sha)` on successful landing/enqueue without failing offline or unconfigured merges.
- **Review-time `Ask first` metadata & `checkpoint` (`packages/cli/src/review-record.ts`):** emit `decisions` (matching the shared structured shape from [auto-merge-outcomes.md](/quest/m1/insight/auto-merge-outcomes.md)), `authorAccess`, deterministic rule/merge-gate changed-path flags (`CODEOWNERS`, `docs/CODEOWNERS`, `.github/`, and agent instruction/rule paths), and `checkpoint` (matching `PostedCheckpoint`/`parseCheckpoint` in `packages/core/src/core/reviews.ts`) on `ReviewRun`.
- **Contract cleanup:** remove the newly emitted fields/endpoints—including `checkpoint`—from `Unsent`/`Unemitted`/`Unposted` in `packages/server/test/wire.ts` and verify `server-skew` passes.
- **Authorized skill and guide edits:** update `assets/AGENTS.md` (`## Merge picks`) and `assets/skills/merge.md` to instruct coordinators to pass `--auto` on auto-merges.

Tests: CLI merge-mode emission tests (including offline/unconfigured non-blocking behavior), `review-record` metadata and `checkpoint` emission tests, and `just check` / `server-skew`.

## Required

- [Expand server schema and dashboard for auto-merge vs Ask-first outcomes](/quest/m1/insight/auto-merge-outcomes.md) - server wire schema and ClickHouse ingest must land first

## Waiting

- Host configuration: deploy `packages/server` with its migration from a commit containing [auto-merge-outcomes.md](/quest/m1/insight/auto-merge-outcomes.md), and verify via `quest query` that the new merge-mode and `review_runs` columns exist before releasing CLI senders that emit them.
