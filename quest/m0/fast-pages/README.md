# Make kixel.quest pages 100x faster

## Goal

`/`, `/inbox`, `/factory`, and `/queue` answer in tens of milliseconds (~20-50ms), down from the measured [production baseline](https://github.com/kixel-ai/quest/pull/1077), while keeping D1 strictly global (preserving [d1-exit](/quest/m0/d1-exit/README.md)) and preserving every page's distilled operator data and drill-downs.

Non-goals: moving per-repository event/index tables back into D1, changing background GitHub sync cadence, signed-out public edge caching (dropped in internal only), or replacing server-rendered HTML with a client SPA.

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan`), amended 2026-11-29 after dropping public access:

- ✅ Combine immediate query/cache/bug cuts with a dedicated co-located shared `ReadHub` Durable Object beside `Live` holding compact per-repo snapshots in RAM + SQLite, keeping D1 strictly global (rejected: per-repo materialized snapshot rows in D1; one DO per person with a separate public cache; quick wins + edge cache only).
- ✅ Bucket snapshot time windows for overview `pulse` and `/factory` spans (`1d`, `7d`, `30d`) into UTC-hour buckets (last 48h) plus UTC-day buckets (last 60d), while `/factory/pulls` and other drill-downs stay exact on `Repository` DOs (rejected: UTC-day buckets only; storing 60 days of raw event tuples in the snapshot DO for exact millisecond rolling windows).
- ✅ Keep lightweight navigation that preserves the `/live` WebSocket across tab switches and eliminates the `onopen` double-fetch (signed-out public edge caching dropped 2026-11-29 with public access; rejected: server TTFB only with full MPA reloads).
- ✅ Milestone `m0`: multi-second production page loads slow every daily triage and merge session today.

This epic's own work, once every child lands: measure `/`, `/inbox`, `/factory`, and `/queue` on production (desktop and phone) using the `Server-Timing` header, compare against the production baseline, and record the before/after numbers in the finishing PR.
That measurement also stands as the after numbers for [quick-wins](https://github.com/kixel-ai/quest/pull/1081), whose PR recorded only the baseline (decided 2026-11-30, maintainer, `/quest-run`: ✅ fold them in here; rejected: a follow-up quest measuring right after it deploys, measuring on a preview with no signed-in production data).

## Related

- [Keep only global state in D1](/quest/m0/d1-exit/README.md) - keeps D1 free of per-repository tables
- [Keep the factory page to metrics, with each list a drill-down](/quest/m0/factory-drilldowns.md) - shrinks `/factory`'s HTML payload and moved-out queries
