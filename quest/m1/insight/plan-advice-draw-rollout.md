# [XS] Verify server accepts the routing's plan-advice draw before the CLI sends it

## Goal

Confirm the live Kixel Quest server is deployed with optional `Routing.planAdvice` ingest and migration `0046_routing_view.sql` from [kixel-ai/quest#1879](https://github.com/kixel-ai/quest/pull/1879) before [plan-advice-draw.md](/quest/m1/insight/plan-advice-draw.md) sends the draw from `packages/cli`.

## Plan

Split from [kixel-ai/quest#1879](https://github.com/kixel-ai/quest/pull/1879) to keep `server-skew`'s expand-before-contract deploy order. Once live ingest and ClickHouse are verified, delete this quest so [plan-advice-draw.md](/quest/m1/insight/plan-advice-draw.md) unblocks.

## Waiting

- Host configuration: apply the ClickHouse migrations and deploy `packages/server` built from a commit containing [kixel-ai/quest#1879](https://github.com/kixel-ai/quest/pull/1879); verify via `quest query "DESCRIBE TABLE ui_writer_pulls"` that `plan_advice` exists.
