# [S] Delete the unused flake pipeline and hide archived repositories

## Goal

Remove the `junit_results` table, `ui_flakes` view, their ingest, and the dashboard flake queries, which recorded no failed or flaky test in any repository, and leave archived repositories out of `v_quests`, `v_open_prs`, and backlog totals.

Non-goals: removing the JUnit parsing in `packages/land/src/land-watch-red.ts`, which reads GitHub Actions logs directly; changing `ci_runs`, `ci_stages`, or `benchmarks`; or changing `ui_host_coverage`, which already drops a host 30 days after its last event.

## Plan

Decided 2026-12-22 (maintainer, `/quest-plan` factory audit): ✅ delete the dead pipeline (rejected: fixing JUnit failure uploads across repositories to keep `ui_flakes`).

Observed 2026-12-22: one repository sent 10,337 `junit_results` rows in 14 days, none `failed` or `flaky`. An archived repository still contributes 88 open quests to `v_quests`.

- Drop the view and table, stop writing rows in `packages/server/src/rows.ts`, stop collecting per-test rows in `packages/cli/src/ci-post.ts`, and delete the queries and table in `packages/server/dashboards/`. Accept and ignore a `tests` field from older senders until they upgrade.
- Filter on the existing `app_repositories.archived` column. Keep archived repositories' landed work and spend.
- Run `server-skew` with the usual checks.

## Related

- [Contract the host-metrics wire to gate runs and cache savings once every sender has upgraded](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - sibling telemetry cleanup
