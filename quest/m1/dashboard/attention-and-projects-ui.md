# [L] Build the 4-tab shell, Attention home page, and unified Projects workspace

## Goal

Replace the 6-tab frontend shell (`Overview`, `Watch`, `Quest log`, `Pipeline`) in `packages/server/dashboards/ui/` with a 4-tab hash-routed shell (`Attention`, `Projects`, `Models & Spend`, `System`), implementing the exception-first **Attention** home page and unified **Projects** workspace (repositories status/milestones + per-repo Quests, PRs & Queue, CI, and Trends), fixing drawer layout clipping and missing GitHub/CLI links.

Non-goals: rebuilding the `Models & Spend` and `System` sub-tabs on the new per-subtab endpoints or deleting the legacy server endpoints (handled in the paired Models & System UI quest; until that lands, the `Models & Spend` and `System` nav tabs continue rendering their existing views and loading their legacy `/dashboard/overview` + tab endpoints cleanly inside the new shell).

## Plan

Decided 2026-12-14 (maintainer, `/quest-plan`):
- ✅ 4-tab IA: **Attention** (Home), **Projects**, **Models & Spend**, **System** (rejected: 5-tab splits; separate Quests/Pipeline tabs).
- ✅ Strictly read-only UI with 1-click GitHub deep links and copyable CLI command hints (rejected: `localStorage` snooze/hide).

Implementation details:
- **Shell, routing, and drawers (`dashboard.js`, `dashboard.css`, `display.js`)**:
  - Make `location.hash` the single source of navigation state (`#attention`, `#projects`, `#projects/<owner>/<repo>/<tab>`, `#models/<tab>`, `#system/<tab>`), using ordinary `<a href="#...">` links and a single route parser on initial load and `hashchange` so clicks, refresh, bookmarks, and browser Back/Forward follow one path without synchronizing duplicate `page`/`selected`/`perf`/`analysis` variables.
  - **Eliminate the layout-shifting `"Updating…"` top bar**: remove `status.innerHTML = note("Updating…")` on navigation so clicking a tab never injects a sticky banner above the header that pushes the page down. Switch the active nav state and view immediately on click (rendering cached data right away while refreshing quietly in the background, showing a compact in-place loading placeholder inside `<main>` only when the target view has no cached data yet, and indicating background refresh subtly on the header clock button without shifting layout). Reserve `#status` strictly for error notices.
  - Preserve the bootstrap error watchdog and lazy `/live.js` import from [dashboard-chrome-load.md](/quest/m0/visibility/dashboard-chrome-load.md).
  - Fix `#drawer .sheet` CSS clipping (`display: flex; flex-direction: column;` with `> * { flex-shrink: 0; }` instead of `display: grid; height: 100%` squashing `.surface { overflow: hidden }` panels).
  - Fix PR drawer hierarchy: render **Status & structured waits** (separating Maintainer decisions with choices/recommended pick, Maintainer free-form prose questions, Maintainer actions/PC steps, and outside/agent waits) at the top, omit blank `—` lifecycle rows, format raw `>=1000 ms` durations in timeline details (e.g., `3h 2m`), and link directly to GitHub PR / quest / Actions.
  - Fix Quest drawer: proper singular/plural (`1 requirement`, `1 wait`), link non-quest dependency paths (such as epic `README.md`s) to GitHub `/blob/HEAD/...`.
- **Attention (Home `/`, backed by `/dashboard/attention`)**:
  - **Needs me** section at top: groups **Ready PRs needing a pick or AFK review** (ready PRs with `afk_unsure`, passed review not yet queued, or ready maintainer waits), **Maintainer decisions** (showing choices and the `(Recommended)` option inline), **Maintainer questions** (`kind = "prose"` free-form waits on PRs and quests), and **Maintainer actions / PC steps** (`kind = "action"`), with 1-click GitHub links and copyable CLI command hints (`quest-merge`, `quest-back`, `quest-iterate`, `quest-plan`). Reserve the calm green empty state strictly for zero items across all four groups.
  - **Broken right now** section: surfaces high-failure CI workflows (≥50% fail rate with direct GitHub Actions links), merge queue backlogs (depth ≥ 10 linking to `#projects/<repo>/queue`), open dropped PRs (showing drop reason inline), high closed-unmerged PR churn spikes, stale open PRs (>7d), and stale hosts / dead telemetry streams (including stale non-expected hosts). Never shows permanent empty cards for unpopulated features (`Releases`, `Subscriptions`, unseeded `Imports`).
  - **Active projects strip**: compact table of active repos (filtering out zero-activity repos by default, with toggle to all/archived), showing health dot, Maintainer waits, Draft/Ready/Merging counts, quest progress bar, 7d merges, and 7d spend, clicking straight into `#projects/<repo>`.
  - **Slim 7d/1d pulse bar** (Merges, Escapes, Spend, Sessions) linking into `#models/spend` and `#models/quality`, plus compact **Recent sessions** table showing resolved model/effort, clickable PR/quest, repo, and host links.
- **Projects (`#projects`, backed by `/dashboard/projects` + `/dashboard/project?repo=...`)**:
  - Directory view (Active / All / Archived filter + search + Status vs Milestones toggle + `Releases` propagation table hidden when empty) plus single-repo workspace with a clean repo switcher (active repos with quests/PRs grouped first; archived repos labeled separately; selecting a repo without quests never destroys navigation) and GitHub quick links (`GitHub`, `PRs`, `Actions`, `Issues`).
  - Per-repo sub-tabs:
    - **Quests**: natural numeric milestone ordering matching `MILESTONE_ORDER` (`comparePaths`), GitHub link on each milestone folder, state filter and search.
    - **PRs & Queue**: wrapped `Queue polls` PR chips (testing PRs pinned first in green, collapsed past 12 with `+N more`), queue wait/build charts, PR search + `Dropped`/`Waiting`/`Merging`/`Ready`/`Draft` filters paginated to 25 rows, and `Queue history` reachable without scrolling past hundreds of PRs.
    - **CI & Trends**: 14-day merges/escapes/spend chart and the repository's 7-day CI job health with Actions links.
- Add unit tests in `packages/server/test/display.test.js` for formatting helpers (`bytes`, `plural`, `formatMsText`, `sortMilestones`, hash route parsing/serialization) and verify all dashboard pages render cleanly with `just check` and `just test`.

## Required

- [Fix authenticated Chrome dashboard load stall and bootstrap errors](/quest/m0/visibility/dashboard-chrome-load.md) - lands the bootstrap error watchdog and lazy `/live.js` import on `dashboard.js` and `index.html` first so this rewrite preserves them cleanly
- [Split dashboard API endpoints by view and repository](/quest/m1/dashboard/split-endpoints.md) - provides `/dashboard/attention`, `/dashboard/projects`, and `/dashboard/project`
