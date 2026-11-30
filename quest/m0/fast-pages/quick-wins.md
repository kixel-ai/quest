# [M] Eliminate page query multipliers, cache bugs, and unindexed scans

## Goal

`/`, `/inbox`, `/factory`, and `/queue` stop running redundant fan-outs, sequential waterfalls, broken cache keys, and unindexed SQLite full-table scans, cutting current 2.9s-7.1s page loads sharply ahead of [ReadHub](/quest/m0/fast-pages/read-hub.md) and lowering the write-side cost of building per-repo snapshots.

## Plan

Found by 2026-11-28 and 2026-11-29 code audits of `src/index.tsx`, `src/auth.ts`, `src/fanout.ts`, `src/factory.tsx`, `src/inbox.ts`, `src/cards.ts`, `src/overview.ts`, `src/queue.ts`, `src/repository.ts`, `src/store.ts`, `src/transcripts.ts`, and `src/ui/page.tsx`:

- **Auth and header waterfalls:**
  - Merge `auth.sessionPerson()` (`find` + `person` in `src/auth.ts`) into one D1 query.
  - Remove `<Page>`'s sequential post-route `overview.tally()` (`src/ui/page.tsx`): reuse the tally already computed on `/` and `/inbox`, and run it in parallel with route data on `/factory` and `/queue` (skip it completely on `/login`, `/tokens`, `/people`, and `/repos`).
  - Keep the initial `/live` `onopen` catch-up fetch in `src/client/app.ts` here only until [persistent WebSocket nav](/quest/m0/fast-pages/edge-and-nav.md) replaces it with `ReadHub` revision checks.
- **Route fan-out multipliers, live I/O leaks, and cache bugs:**
  - Fix `factory.kept()` (`src/factory.tsx`), which embeds raw millisecond `Date.now()` in its cache key (`src/index.tsx:953`, causing a 100% miss rate on `/factory`), move `caches.default.put` to `waitUntil`, and skip materializing unused `PullSet` drill-down arrays on `/factory`.
  - Deduplicate repeated `fanout.repositories` / `withHistory` and `closedPulls` reads within one request (e.g., `/factory` currently runs ~23 fan-outs and ~26-28 DO RPCs per repo).
  - On `/inbox`, stop fetching tabs/states the current view does not show, and replace per-repo sequential D1 `standIn` queries inside `cards.read()` (`src/cards.ts`) with one batched read.
  - On `/queue`, collapse `queues.list()`'s two sequential DO rounds per repo (`gated` then `view`) into one.
  - Fix newly found non-hot-path slowdowns: remove the blocking live GitHub `GET /app` call on `GET /repos` (`src/index.tsx:1619-1623`), stop recomputing all of uncached `trends.trends()` on `GET /factory/pulls?set=trend:...` (`src/index.tsx:1073-1074`), parallelize `GET /list?kind=quiet` (`src/dashboard.tsx:356-368`), and skip the R2 `list` call on `GET /tokens` when transcripts are off (`src/transcripts.ts:267`).
- **`Repository` DO SQLite hot path:**
  - Cache `#derived` in memory on `Repository` (`src/repository.ts`, like `#caughtUp`) instead of calling `ctx.storage.get(DERIVED)` on every `VIEWING` query.
  - Stop wrapping pure read-only `SELECT` calls in `storage.transactionSync` (`src/store.ts`).
  - Add missing indexes in `src/store.ts`: `closed_pulls (closed_at)` / `(base, merged_at)`, `review_findings (repository_id, number, round_id)`, `runs (repository_id, started_at)`, and `prompts (repository_id, present, answered_at)`.

Measure before and after on production using [page timing](/quest/m0/page-timing.md)'s `Server-Timing` header and record the numbers in the PR body.

Tests: unit/integration tests covering `/factory` cache hit without millisecond drift, single-tab `/inbox` loading, non-blocking `/repos`, and preserved page outputs.

## Related

- [Record where the slow pages' time goes on production](/quest/m0/page-timing.md) - measures before and after
- [Keep the factory page to metrics, with each list a drill-down](/quest/m0/factory-drilldowns.md) - removes moved-out `/factory` sections
