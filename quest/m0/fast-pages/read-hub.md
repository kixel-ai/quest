# [L] Serve hot pages from a shared ReadHub Durable Object

## Goal

`/`, `/inbox`, `/factory`, and `/queue` answer in ~20-50ms via one D1 session query plus one RPC to a dedicated co-located shared `ReadHub` Durable Object (beside `Live`), eliminating per-request fan-out to every `Repository` Durable Object while keeping D1 strictly global ([d1-exit](/quest/m0/d1-exit/README.md)).

Drill-down routes (`/factory/pulls`, `/list`, `/factory/series/:id`, short PR detail pages) continue reading `Repository` DOs on demand.

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan`), simplified 2026-11-29 after dropping public access and hosted forge:

- ✅ **Shared `ReadHub` DO, keeping D1 strictly global** (rejected: materialized per-repo summary rows in D1; one DO per person with a separate public cache). Heavy raw tables, events, and SQLite scans stay isolated in each `Repository` DO; `ReadHub` holds only compact precomputed per-repo snapshots in RAM + DO SQLite, giving O(1) writes per repo mutation and 1 RPC per page load.
- ✅ **UTC-hour + UTC-day snapshot buckets** (rejected: UTC-day buckets only; storing 60 days of raw event tuples in the snapshot DO for exact millisecond rolling windows). Each repository pushes 48 hourly buckets (for 24h pulse and 1d factory spans) plus 60 daily buckets (for 7d and 30d spans) so snapshots stay small and need no periodic clock-driven recomputation while staying within 1 hour of rolling `now`.

Design constraints and recommendations:

- **Placement and topology:** Run `ReadHub` as its own Durable Object beside `Live` with a `locationHint` near D1 and primary operators, rather than extending the singleton `Live` DO, so WebSocket traffic and broadcasts do not share a thread with snapshot reads and writes. Track a single monotonic snapshot content revision in `ReadHub` that [persistent WebSocket nav](/quest/m0/fast-pages/edge-and-nav.md) compares across HTML renders and `/live` messages (no `public_visibility_epoch` or per-repo `readers` table needed after internal only).
- **Org-scoped authorization:** The Worker reads the viewer's verified org memberships in the same single D1 session query and passes only the viewer's allowed orgs/repository IDs to `ReadHub`; `ReadHub` never authorizes on its own. Repository removal immediately purges its snapshot from `ReadHub`.
- **Write-behind push chokepoints:** Compute and push compact per-repo snapshots (`overview`, `inbox`, `queue`, `factory` buckets + `metrics_glance`) from each `Repository` DO at the existing `live.notify` chokepoints, coalescing bursts if needed, and calling `live.notify` after the snapshot update lands. Also cover `inbox.defer`/`inbox.undefer`.
- **Per-user deferrals:** Keep `prompt_defers` reachable without repo fan-out (stored or mirrored in `ReadHub` SQLite keyed by `(person, repository_id, prompt_id)`) so inbox counts and lists filter deferrals in RAM inside the single `ReadHub` read.
- **Cold backfill and DO RPC skew:** Persist snapshots in `ReadHub`'s SQLite so eviction never causes fan-out. Seed missing repositories cleanly on first deploy, reconcile sweep, and `/rebuild`, and obey `scripts/skew.ts`'s two-deploy rule for any new DO binding or RPC method.

Measure before and after on production via `Server-Timing` and record the latency cut in the PR body.

Tests: integration tests proving mutations update `ReadHub` snapshots and render identically across `/`, `/inbox`, `/factory`, and `/queue`; eviction/reload restores from `ReadHub` SQLite with zero `Repository` DO calls; repository removal immediately purges its snapshot; per-user deferrals filter only that person's inbox; and hourly+daily buckets aggregate accurately across UTC day boundaries.

## Required

- [Eliminate page query multipliers, cache bugs, and unindexed scans](/quest/m0/fast-pages/quick-wins.md) - cleans up the shared page handlers and indexes snapshot queries first

## Related

- [Keep only global state in D1](/quest/m0/d1-exit/README.md) - keeps D1 free of per-repository tables
- [Keep the factory page to metrics, with each list a drill-down](/quest/m0/factory-drilldowns.md) - aligns `/factory` snapshot shape with summary-only sections
