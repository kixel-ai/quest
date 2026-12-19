# [M] Per-model throughput and duration trends and /api/health degradation check

## Goal

Add a shared ClickHouse per-model hourly throughput (`output_tokens / active_ms`) and duration (`p50`/`p90`, overall and reviewing) rolling-baseline view powering both a `Models & Spend` trend panel (with an `Attention` degradation callout) on `kixel.quest` and an informational (`ok: true`, HTTP 200) per-model throughput degradation check on `/api/health` with zero server-side alert dispatch.

## Plan

Decided 2026-12-18 (maintainer, `/quest-import` of [#2223](https://github.com/kixel-ai/quest/issues/2223) and [#2224](https://github.com/kixel-ai/quest/issues/2224)):

- ✅ Fold [#2223](https://github.com/kixel-ai/quest/issues/2223) and [#2224](https://github.com/kixel-ai/quest/issues/2224) into one quest sharing a single ClickHouse view (rejected: separate quests, closing either).
- ✅ Keep the `/api/health` check informational (`ok: true`, HTTP 200, like `prSpend`) with a `kixel-ai/dotfiles` follow-up ([kixel-ai/dotfiles#1260](https://github.com/kixel-ai/dotfiles/issues/1260)) to alert/route upstream model degradation separately from `kixel.quest` 503 outages (rejected: HTTP 503 `ok: false`, server-side `POST /alerts` / Discord dispatch).
- ✅ Degradation threshold: compare the recent 2h window against the prior 7d rolling baseline (excluding the recent 2h window so a fresh drop does not dilute its own baseline), requiring at least 10 active sessions in both windows, and flag a model degraded when recent throughput is `< 35%` of baseline (rejected: `cacheHitRate` 6h/50/50% constants, 1h/10/50%). Surface degraded-since timestamp, current vs rolling baseline `tok/active s` and `p50` duration, and top hosts currently running sessions on that model.

Implementation notes:

- Add a ClickHouse migration in `packages/server/migrations/` defining the shared hourly per-model throughput and duration view over `v_sessions` / `sessions`: token-weighted active throughput (`sum(output_tokens) / (sum(active_ms) / 1000)` treating missing/zero `active_ms` as null/excluded rather than zero), `p50`/`p90` overall and `role = 'reviewing'` duration, session count, and data freshness. Grant read access to the read-only dashboard/health role (`quest_ro`).
- Wire the dashboard queries and UI in `packages/server/dashboards/` (`pages.ts`, `queries.ts`, and `ui/dashboard.js` — not non-existent `packages/server/src/ui/panels.ts`): add a per-model throughput & duration trend panel with rolling baseline comparison under the `Models & Spend` tab, and surface any degraded model in the `Attention` tab callout.
- Add the informational `modelThroughput` check to `handleHealth` in `packages/server/src/health.ts` reading from the same shared ClickHouse view (`ok: true` even when degraded or on query error, matching `prSpend` and `streams`), returning per-model status, degraded-since timestamp, current vs baseline `tok/active s` and `p50` duration, and top active hosts.
- Test ClickHouse view math (including missing `active_ms`, `< 10` session sparse windows, 2h vs prior 7d non-overlapping baseline, `< 35%` degradation boundary, and top hosts), dashboard queries/rendering, and `/api/health` returning HTTP 200 with `ok: true` when a model degrades in `packages/server/test/`.

## Closes

- [#2223](https://github.com/kixel-ai/quest/issues/2223)
- [#2224](https://github.com/kixel-ai/quest/issues/2224)

## Related

- [kixel-ai/dotfiles#1260](https://github.com/kixel-ai/dotfiles/issues/1260) - follow-up for `kixel-quest-health` to read `/api/health`'s informational model-throughput check and route degradation alerts separately from 503 outages
