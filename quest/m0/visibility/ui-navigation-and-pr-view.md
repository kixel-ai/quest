# [M] Add ClickHouse filter dropdowns, /ops sub-tabs, and PR detail drill-down

## Goal

Upgrade `packages/server`'s dashboard navigation and drill-down workflows: replace free-text filter `<input>` fields with searchable dropdowns populated from ClickHouse and quick time-window pills (`1d`, `7d`, `30d`) that update panels in place via URL history without full page reloads and preserve active filters across top-level nav tabs; split `/ops`'s 17 vertically stacked panels into URL-addressed sub-tabs (`CI & Queue`, `Hosts & Waits`, `Caches & Quota`); and add a clickable PR detail view (`/pr/:owner/:repo/:number`) unifying a single PR's lifetime spend, benchmark measurements, review rounds, tiebreaker rulings, and attributed culprits/fixes on one page.

Non-goals: adding a separate frontend framework, replacing GitHub's PR diff/code-review UI, or adding unbounded full-table scans for filter autocomplete.

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` fixing `kixel.quest`'s navigation and drill-down UX):

- ✅ Replace free-text filter inputs with ClickHouse-populated searchable dropdowns persisted across nav tabs without full page reloads, split `/ops` into sub-tabs, and add a clickable PR detail view (bundled with the `m0` UI overhaul ahead of [end-to-end verification](/quest/m0/visibility/verify.md)).

Implementation guidance:

- **Filter discovery & stateful nav (`packages/server/src/ui/`):**
  - Add a bounded, cached read-only endpoint (`/api/filters`, outside `/api/ui/:panel` to avoid route collision and registered on the same Cloudflare Access middleware and single-flight cache) returning distinct repositories (from `ui_quests`, `ui_open_prs`, `ui_spend`, and `ui_task_cache`, preserving `name (id N)` disambiguation and `Unattributed`), hosts (from `ui_host_overview` and `ui_quota`), and milestones from ClickHouse.
  - Render searchable combobox selectors (letting users also apply any exact typed value missing from the suggested catalog) plus quick window pills (`1d` / `7d` / `30d`, mapping to `days=1|7|30`) in a compact sticky filter bar. Changing any filter updates `location.search` via `history.replaceState` and re-fetches only the active page's panels (aborting in-flight requests cleanly), and nav links carry active shared filters (`repo`, `days`, `host`) when switching between `/`, `/routing`, `/quality`, and `/ops`.
  - Allow clicking a repository, host, or milestone cell in summary tables to apply that filter immediately.
- **`/ops` sub-tabs:**
  - Group `/ops`'s 17 panels into three URL-addressed sub-tabs (`?tab=ci` default: `queue`, `drops`, `benchmarks`, `flakes`; `?tab=hosts`: `hosts`, `saturation`, `workloads`, `hostCommands`, `hostWaits`, `shellCpu`, `shellExits`; `?tab=caches`: `hostCacheEstimates`, `hostCacheCounts`, `promptCache`, `quota`, `taskCacheRepos`, `taskCacheTasks`).
  - Fetch only the active tab's panels (keeping server load low and page scroll bounded) and preserve `?tab=` in URL history.
- **Dedicated PR detail view (`/pr/:owner/:repo/:number`):**
  - Route `/pr/:owner/:repo/:number` behind Cloudflare Access (validating owner/repo/number strictly), rendering a single-PR summary header (title, state, risk tier + reason, GitHub link, total spend + completeness, tokens, active/wait/CPU totals) alongside focused panels for that PR's sessions, review runs & rounds (including findings/outcomes and parsed tiebreaker rulings from `review_runs.disputes`), and attributed culprits/fixes (`ui_bugs`).
  - Make PR numbers/titles across `/`, `/routing`, and `/quality` link directly to `/pr/:owner/:repo/:number` (while keeping the external GitHub link beside it) so maintainers never have to copy-paste PR numbers into a filter box.

Tests: `packages/server/test/ui.test.ts` and `packages/server/test/pages.test.ts` cover `/api/filters` bounding/caching and exact-value fallback outside the catalog, `/ops?tab=...` panel scoping and invalid-tab handling, `/pr/:owner/:repo/:number` validation and rendered data across seeded sessions/reviews/breakages, and filter preservation across routes.

## Required

- [Redesign packages/server UI with Quest theme, ECharts, and Bun-bundled client](/quest/m0/visibility/ui-design-system.md) - provides the Bun-bundled TypeScript client, Quest theme components, and ECharts primitives
