# [S] Prune maintainer-approved CLI commands, flags, and server reports surface

## Goal

Execute the maintainer-gated removals identified by the complete CLI and server usage inventory in [PR #3167](https://github.com/kixel-ai/quest/pull/3167), after the safe dead-view and dead-write removals (`v_dispute_win_rates`, `v_dispute_rulings`, `v_host_observations`, and `finding_acceptances` writes) have landed.

Non-goals: weakening the external `/quest-run` compatibility floor (`init`, `setup`, `check`, `unblocked`, `next`, `start`, `review`, `gate`, `pr`, `vision`, `context`, `skill`, `mv`, `rm`), breaking `quest gate <cmd>` callers, or removing active ClickHouse visibility tables (`sessions`, `review_runs`, `v_escaped_bugs`, `v_landed`, `host_gate_runs`).

## Plan

Completed in PR #3167:
- Full usage inventory of all 36 top-level CLI commands, 31 subcommands (including 15 `quest pr *` and 4 `quest records *`), 202 flags, 20 HTTP/ingest routes, 11 dashboard pages, 61 `/reports/*` endpoints across 11 query modules, and 97 ClickHouse views against skills, workflows, scripts, docs, tests, downstreams, and live ClickHouse traffic.
- Dropped unused ClickHouse views `v_dispute_win_rates`, `v_dispute_rulings`, and `v_host_observations` in migration `0026_drop_unused_views.sql`, removed the orphaned `finding_acceptances` write in `packages/server/src/endpoints/reviews.ts`, and left `#3162`-scoped dead code (`pressured()`, `--settle-afk`/`--index`, hooks, `packages/land`, review logs, cache keys) untouched.
- Verified that `v_workflow_ingestion_coverage` is still used by a private downstream and must be kept.

Remaining after maintainer decisions settle:
- Execute every approved removal from `## Waiting`, using expand-contract where deployed wire boundaries apply (`AGENTS.md`), updating `docs/`, `llms.txt`, and tests in sync.
- Once prior server versions have rolled off, add a follow-up migration to drop retired empty/unwritten tables (`host_snapshots`, `host_observations`, `host_observations_feed`, `finding_acceptances`) if approved.

## Waiting

- Maintainer: Retire the 61 `/reports/*` fixed report endpoints (`packages/server/dashboards/queries.ts`) and their 21 exclusive `ui_*` views (`ui_pr_disputes`, `ui_tiebreaker_escapes`, `ui_ci_stages`, etc.) once the private downstream smoke test drops `/reports/pulse?days=7`?
  - Retire `/reports/*` and the 21 exclusive `ui_*` views (Recommended) - zero dashboard UI callers; replaced by `/dashboard/*` and `quest query`
  - Keep `/reports/*` - preserve fixed JSON report URLs
- Maintainer: Retire `quest ci post --stages` (keeping the `ci_stages` table, optional server wire field via expand-contract until older senders drain, and `ui_ci_stages` while `/reports/ciStages` remains)?
  - Retire `quest ci post --stages` (Recommended) - zero callers in workflows/scripts/downstreams; `ci_stages` has been quiet since 2026-12-25
  - Keep `--stages` - retain custom CI stage uploads
- Maintainer: Retire legacy `quest pr land --land <sha>` after updating downstream callers (`moq-dev/moq`, `kixel-ai/rind`, `kixel-ai/token-max`, and a private downstream) to positional `<sha>`?
  - Retire `--land <sha>` after downstream updates (Recommended) - duplicates positional `<sha>`
  - Keep `--land <sha>` - keep compatibility with older invocations
- Maintainer: Retire or keep low-usage public CLI commands (`quest waiting`, `quest review range`, `quest pr resolve`, `quest pr create`) and zero-caller documented flags (`quest loop --hand-off`, `quest issues --include-covered`, `quest test --units-empty`/`--explain-key`/`--no-remote-cache`, `quest setup --reconfigure`)?
  - Keep operator/debug flags and `quest pr create`, retire `quest review range` and `quest pr resolve` (Recommended) - cuts unused commands while keeping standalone PR creation and debugging flags
  - Keep all of them - no user-facing CLI breaks
  - Retire `quest waiting` too in favor of `quest next` - smaller top-level surface
- Maintainer: Drop retired ClickHouse tables (`host_snapshots`, `host_observations`, `host_observations_feed`, `finding_acceptances`) once server versions writing `finding_acceptances` have rolled off?
  - Drop in a post-rollout migration (Recommended) - removes dead schema from `quest query --schema`
  - Keep tables for archival retention - zero schema deletion risk
