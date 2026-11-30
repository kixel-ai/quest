# Make kixel.quest pages 100x faster

## Goal

`/`, `/inbox`, `/factory`, and `/queue` answer in tens of milliseconds (~20-50ms) instead of today's 2.9s-7.1s, while keeping D1 strictly global (preserving [d1-exit](/quest/m0/d1-exit/README.md)) and preserving every page's distilled operator data and drill-downs.

Non-goals: moving per-repository event/index tables back into D1, changing background GitHub sync cadence, signed-out public edge caching (dropped in internal only), or replacing server-rendered HTML with a client SPA.

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan`), amended 2026-11-29 after dropping public access:

- ✅ Combine immediate query/cache/bug cuts with a dedicated co-located shared `ReadHub` Durable Object beside `Live` holding compact per-repo snapshots in RAM + SQLite, keeping D1 strictly global (rejected: per-repo materialized snapshot rows in D1; one DO per person with a separate public cache; quick wins + edge cache only).
- ✅ Bucket snapshot time windows for overview `pulse` and `/factory` spans (`1d`, `7d`, `30d`) into UTC-hour buckets (last 48h) plus UTC-day buckets (last 60d), while `/factory/pulls` and other drill-downs stay exact on `Repository` DOs (rejected: UTC-day buckets only; storing 60 days of raw event tuples in the snapshot DO for exact millisecond rolling windows).
- ✅ Keep lightweight navigation that preserves the `/live` WebSocket across tab switches and eliminates the `onopen` double-fetch (signed-out public edge caching dropped 2026-11-29 with public access; rejected: server TTFB only with full MPA reloads).
- ✅ Milestone `m0`: multi-second production page loads slow every daily triage and merge session today.

This epic's own work, once every child lands: measure `/`, `/inbox`, `/factory`, and `/queue` on production (desktop and phone) using [page timing](/quest/m0/page-timing.md)'s `Server-Timing` header, compare against the baseline recorded there, and record the before/after numbers in the finishing PR.

## Required

- [Record where the slow pages' time goes on production](/quest/m0/page-timing.md) - records the production `Server-Timing` baseline before the cuts land

## Related

- [Keep only global state in D1](/quest/m0/d1-exit/README.md) - keeps D1 free of per-repository tables
- [Keep the factory page to metrics, with each list a drill-down](/quest/m0/factory-drilldowns.md) - shrinks `/factory`'s HTML payload and moved-out queries
