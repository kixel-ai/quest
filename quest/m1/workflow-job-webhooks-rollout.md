# [XS] Enable GitHub App workflow_job/workflow_run webhooks and verify runner-waits parity

## Goal

Enable `Actions: read` permission and `workflow_job` / `workflow_run` webhook subscriptions on the `kixel-quest` GitHub App, confirm live deliveries populate ClickHouse across admitted repositories and uninstrumented workflows (including `deploy`), and verify attempt counts, queue-to-start waits, median, nearest-rank p95, and max parity against `runner-waits` so downstream [kixel-ai/dotfiles#1105](https://github.com/kixel-ai/dotfiles/issues/1105) can cut over off GitHub REST.

## Plan

Decided 2026-12-13 (maintainer, `/quest-import` for [#2044](https://github.com/kixel-ai/quest/issues/2044)):

- ✅ Split the GitHub App rollout and parity verification into this follow-on quest after server ingestion so the server code lands without an active `## Waiting` item, and keep `#2044` open until live ClickHouse data passes parity (matching downstream `kixel-ai/dotfiles`'s `quest/m1/runner-waits-clickhouse.md` wait condition).

Decided 2026-12-13 (afk, `/quest-afk`): count workflow streams as expected only after subscription.

Done 2026-12-16 (maintainer, /quest-run): production ClickHouse reached migration 0059 with `workflow_jobs`, `workflow_runs` and `v_workflow_ingestion_coverage`; the `kixel-quest` App's `kixel-ai` and `moq-dev` installations already grant `Actions` access and subscribe to `workflow_job` and `workflow_run`, and live rows arrived 2026-12-16 21:36 UTC (kixel-ai/rind) with both streams `fresh` in `ui_ingestion_health`. The remaining coverage and `runner-waits` parity checks below are agent work.

Done 2026-12-16 (agent, [#2170](https://github.com/kixel-ai/quest/pull/2170)): `workflow_jobs` and `workflow_runs` now count in Attention gaps, the Overview health tile and `/api/health`. At 22:53 UTC, after 76 minutes of deliveries, `v_workflow_ingestion_coverage` showed both streams fresh for the 9 `kixel-ai`/`moq-dev` repositories that ran Actions (including `Site deploy`, `Release` and Dependabot workflows without stage instrumentation), and none for `kixelated/*`, none of whose sampled repositories ran Actions in that window.

Decided 2026-12-16 (maintainer, /quest-yolo, [#2170](https://github.com/kixel-ai/quest/pull/2170#issuecomment-7788748803)): ✅ land the Attention/health/coverage work in #2170; `runner-waits` parity runs in a later PR on or after 2026-12-20 over the 2026-12-17..19 UTC window and deletes this quest (rejected: holding #2170 draft until parity).

Now:

- Check `v_workflow_ingestion_coverage` for missing repositories (including a `kixelated/*` repository that ran Actions) and `v_workflow_jobs` for missing run metadata.
- Confirm `quest query` returns fresh `workflow_job` and `workflow_run` rows across admitted repositories, including `deploy` and uninstrumented workflows, with healthy freshness/redelivery status.
- Run a fixed fresh UTC window comparison against `runner-waits`'s current REST output (attempt counts, queue-to-start seconds, median, nearest-rank p95, and max), record the parity summary in the completion PR, and delete this quest to close `#2044`.

## Scheduled

- 2026-12-20 - first full UTC days of deliveries (2026-12-17 to 2026-12-19) for the multi-day parity window

## Closes

- [#2044](https://github.com/kixel-ai/quest/issues/2044)

## Related

- [kixel-ai/dotfiles#1105](https://github.com/kixel-ai/dotfiles/issues/1105) - downstream `runner-waits` ClickHouse migration (`quest/m1/runner-waits-clickhouse.md`) blocked until `#2044` closes with verified ClickHouse data
