# [XS] Enable GitHub App workflow_job/workflow_run webhooks and verify runner-waits parity

## Goal

Enable `Actions: read` permission and `workflow_job` / `workflow_run` webhook subscriptions on the `kixel-quest` GitHub App, confirm live deliveries populate ClickHouse across admitted repositories and uninstrumented workflows (including `deploy`), and verify attempt counts, queue-to-start waits, median, nearest-rank p95, and max parity against `runner-waits` so downstream [kixel-ai/dotfiles#1105](https://github.com/kixel-ai/dotfiles/issues/1105) can cut over off GitHub REST.

## Plan

Decided 2026-12-13 (maintainer, `/quest-import` for [#2044](https://github.com/kixel-ai/quest/issues/2044)):

- ✅ Split the GitHub App rollout and parity verification into this follow-on quest after server ingestion so the server code lands without an active `## Waiting` item, and keep `#2044` open until live ClickHouse data passes parity (matching downstream `kixel-ai/dotfiles`'s `quest/m1/runner-waits-clickhouse.md` wait condition).

Decided 2026-12-13 (afk, `/quest-afk`): count workflow streams as expected only after subscription.

Once the wait clears:

- Include `workflow_jobs` and `workflow_runs` in Attention gap reporting and the health endpoint once subscribed. Check `v_workflow_ingestion_coverage` for missing repositories and `v_workflow_jobs` for missing run metadata.
- Confirm `quest query` returns fresh `workflow_job` and `workflow_run` rows across admitted repositories, including `deploy` and uninstrumented workflows, with healthy freshness/redelivery status.
- Run a fixed fresh UTC window comparison against `runner-waits`'s current REST output (attempt counts, queue-to-start seconds, median, nearest-rank p95, and max), record the parity summary in the completion PR, and delete this quest to close `#2044`.

## Waiting

- Maintainer (action): once workflow webhook ingestion is deployed to the visibility server, enable `Actions: read` permission and subscribe to `workflow_job` and `workflow_run` webhook events on the `kixel-quest` GitHub App (an agent cannot modify GitHub App settings), then confirm live deliveries arrive in ClickHouse via `quest query` and verify parity over a fixed UTC window against `runner-waits` (covering `deploy` and uninstrumented workflows). Delete this item once verified.

## Closes

- [#2044](https://github.com/kixel-ai/quest/issues/2044)

## Related

- [kixel-ai/dotfiles#1105](https://github.com/kixel-ai/dotfiles/issues/1105) - downstream `runner-waits` ClickHouse migration (`quest/m1/runner-waits-clickhouse.md`) blocked until `#2044` closes with verified ClickHouse data
