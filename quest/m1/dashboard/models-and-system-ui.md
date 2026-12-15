# [M] Rebuild Models & Spend and System tabs and remove legacy dashboard endpoints

## Goal

Rebuild the **Models & Spend** and **System** tabs in `packages/server/dashboards/ui/` on top of the split per-subtab endpoints (`/dashboard/models/<tab>` and `/dashboard/system/<tab>`), fixing all remaining layout, pagination, formatting, and cross-link defects, and delete the superseded monolithic `/dashboard/{overview,watch,book,queue,cost,CI,Plans,Caches,commands,data}` endpoints from `packages/server/dashboards/`.

Non-goals: modifying `/reports/*` query contracts or host-side telemetry collection.

## Plan

Decided 2026-12-14 (maintainer, `/quest-plan`): ✅ fold `Spend` and `Quality` into **Models & Spend** and fold `Sources` into **System** as lazily loaded sub-tabs, deleting the superseded monolithic dashboard endpoints once all 4 tabs use the split API (pre-production: no backwards-compatibility shims).

- **Models & Spend (`#models/<tab>`, backed by `/dashboard/models/<tab>`)**:
  - Sub-tabs: `By model`, `Reviewer ROI`, `Decisions`, `Experiments`, `Coverage`, `Spend`, `Quality`.
  - Paginate long tables (`Model performance`, `Writer frontier`, `Reviewer ROI`, `Quality → Culprit and fix`) to 25 rows with search and `"Show all N"` toggle, plus `"Hide thin (<10 PRs)"` toggle on Writer frontier and Reviewer ROI.
  - **Experiments**: render muted/gold `"No assigned PRs"` status instead of a green `"Observed"` pill on cohorts that have only `unknown` assignment rows.
  - **Spend**: left-align the `Trend` sparkline header, omit zero-activity `—` model rows by default, default `Closed-unmerged wasted spend` to `Closed > 0` sorted by highest waste per week with clickable repo links, and hide empty `Subscription pools` when no quota samples exist.
  - **Coverage**: clickable host links into host hardware/coverage drawers.
- **System (`#system/<tab>`, backed by `/dashboard/system/<tab>`)**:
  - Sub-tabs: `Fleet`, `CI`, `Caches`, `CPU & waits`, `Limits & Plans`, `Sources`.
  - **Fleet**: fix host card header text overlap (wrap/stack status badge cleanly), display concise status (`Live`, `Hourly · <age>`, `Stale · <age>`, `Active · no HW`), show heartbeat age and 24h session/review counts on every host card so active hosts without hardware metrics are not blank, and make host names in `Host coverage` clickable.
  - **CI**: render ≥50%-failing jobs first with a `Fail %` column and direct GitHub `Actions` links; collapse empty `Benchmark changes` and `Flaky tests` into one concise line.
  - **Caches**: flag stale cache buckets (`>2h`) with a `Stale` pill, format `*Bytes*` counters in human-readable units (`TB`/`GB`/`MB`) instead of raw integers, and add a `Hit %` column to `Remote task cache` highlighting `0%`.
  - **CPU & waits**: make `Host` and `Repository` clickable links and add a `Fail %` column highlighting high-failure command loops.
  - **Limits & Plans**: remove the dead self-link arrow on `Subscriptions`, pivot `GitHub rate limits` to 1 row per host (`Host`, `REST (core)`, `GraphQL`, `Sample age`) sorted by lowest headroom first with stale sample badges.
  - **Sources**: render `Ingestion` full-width so `Observed` and `Arrived` never clip, add spacing between status pills and reasons, and organize `Supporting reports` into collapsible searchable groups (with `prBugs` titled `"PR culprits and fixes"`).
- **Contract cleanup**:
  - Delete the legacy `/dashboard/{overview,watch,book,queue,cost,CI,Plans,Caches,commands,data}` entries from `packages/server/dashboards/pages.ts` and `packages/server/dashboards/server.ts`, updating `packages/server/test/pages.test.ts`, `packages/server/test/dashboard.test.ts`, and `packages/server/test/dashboard-hosts.test.ts` to cover the split endpoints cleanly.
  - When this final UI quest lands, file a follow-up GitHub issue asking the maintainer to try the redesigned `https://kixel.quest/` after downstream deploy.
- Verification: `just check` and `just test` pass.

## Required

- [Build the 4-tab shell, Attention home page, and unified Projects workspace](/quest/m1/dashboard/attention-and-projects-ui.md) - provides the 4-tab shell and removes the last consumers of the legacy `/dashboard/*` endpoints
