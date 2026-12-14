# [M] Expand server schema and dashboard for auto-merge vs Ask-first outcomes

## Goal

Expand `packages/core` wire schemas (`Unsent`/`Unemitted`/`Unposted` in `packages/server/test/wire.ts` to satisfy `server-skew`) and `packages/server` ClickHouse ingest, webhooks, read-only views, and the built-in Quest dashboard to store and display explicit merge-mode provenance (`auto_merge` | `manual` | `unknown`, keyed by `(repository_id, number, head_sha)`) and `Ask first` exclusion reasons alongside actual PR volume and 7-day escape rates.

Non-goals: proxy heuristics over current ClickHouse tables that cannot distinguish auto-merge from manual `/quest-merge`, pre-2026-12-08 counterfactual simulation, emitting the new fields from `packages/cli` (split into [auto-merge-outcomes-cli.md](/quest/m1/insight/auto-merge-outcomes-cli.md) after server deploy to satisfy `server-skew`), or auto-lowering merge gates without maintainer sign-off.

## Plan

Decided 2026-12-13 (afk, `/quest-afk` from pre-start `quest advise` on [decision convergence](https://github.com/kixel-ai/quest/pull/2047)): ✅ split auto-merge vs `Ask first` outcomes into this telemetry-backed follow-up quest rather than shipping misleading heuristics before merge-mode and exclusion provenance exist in ClickHouse.

Decided 2026-12-14 (maintainer, `/quest-run` from pre-start `quest advise`): ✅ split into Quest 1 (this quest: server expand + webhook capture + views + dashboard) and Quest 2 ([auto-merge-outcomes-cli.md](/quest/m1/insight/auto-merge-outcomes-cli.md): CLI emitters + `quest merge --auto` + skill/guide edits, waiting on server deploy) so `server-skew` passes cleanly (rejected: starting as a single quest; dropping the quest).

- **Wire schema & ClickHouse expand (`packages/core`, `packages/server`):** add optional merge-mode provenance (`auto_merge` | `manual`, keyed by `(repository_id, number, head_sha)`) and optional `ReviewRun` fields (`decisions`, `authorAccess`, and deterministic rule/merge-gate changed-path flags for `CODEOWNERS`, `docs/CODEOWNERS`, `.github/`, and agent instruction/rule paths). List every newly added field/endpoint under `Unsent`/`Unemitted`/`Unposted` in `packages/server/test/wire.ts` so `server-skew` passes before CLI emission rolls out.
- **Webhook-time hold capture (`packages/server/src/shared/webhook.ts`):** record `afk_unsure` and `waiting` counts on `pull_events` inside `pullEvent` on every `pull_request` delivery, since `quest ready` strips `## Waiting`, `quest merge` refuses unsettled `AFK (unsure)`, and `pulls` (`ReplacingMergeTree`) overwrites prior bodies before merge. Reuse existing ClickHouse columns for `quest-plan/*` / `quest-import/*` (`pulls.head_ref`), `--accept` (`review_runs.outcome = 'findings accepted'`), and `checkpoint` (`review_runs.checkpoint`).
- **Read-only view & dashboard (`packages/server/migrations/`, `packages/server/dashboards/`):** add a flat read-only ClickHouse view for `quest_ro` joining `v_landed` with `v_breakages` (avoiding the heavier `v_escaped_bugs` to stay within `quest_ro`'s 10s / 1 GiB limits) and joining merge-mode provenance on `(repository_id, number, head_sha)`. Keep landed PRs with no matching `head_sha` pick as `unknown` (separate from `manual`), and report distinct-PR totals alongside per-reason breakdowns when a PR triggers multiple `Ask first` exclusions. Surface the breakdowns in `packages/server/dashboards/outcomes.ts`, `pages.ts`, `queries.ts`, and `ui/dashboard.js`.

Tests: wire/ingest/skew tests in `packages/server/test/`, webhook `pull_events` tests covering transient `AFK (unsure)`/`## Waiting` holds, and seeded ClickHouse view/dashboard tests verifying `auto_merge` / `manual` / `unknown` keying across requeued heads, multi-exclusion deduplication, and 7-day escape attribution.

## Related

- [Emit auto-merge mode and Ask-first review metadata from CLI](/quest/m1/insight/auto-merge-outcomes-cli.md) - CLI sender side and `quest merge --auto` after server deploy
