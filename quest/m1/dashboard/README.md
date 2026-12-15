# Exception-first dashboard redesign

## Goal

Redesign the built-in `kixel.quest` dashboard (`packages/server/dashboards/`) around an exception-first operator home page ("Needs me now") so a maintainer overseeing many autonomous repositories only needs to step in when something is blocked on a person or visibly broken, replacing the current 6-tab layout (`Overview`, `Watch`, `Quest log`, `Pipeline`, `Models`, `Performance`) and fixing its payload, latency, layout, and link gaps.

Non-goals: host telemetry publisher rollout, issue-seed activation, release-webhook rollout, or subscription-quota logging (already tracked in `kixel-ai/dotfiles` and existing visibility/slim-quest quests).

## Plan

Decided 2026-12-14 (maintainer, `/quest-plan`):

- **4-tab information architecture.** ✅ Replace the 6-tab layout (plus 4 hidden sub-pages) with 4 views: **Attention** (Home — Needs-me waits, Broken right now, compact active-projects health strip, slim 7d pulse), **Projects** (unified Repos + Quests + PRs & Queue + repo CI under one repo picker), **Models & Spend** (Models, Reviewer ROI, Decisions, Experiments, Spend, and Quality/Escapes), and **System** (Fleet/Hosts, CI, Caches, CPU & waits, Rate limits/Plans, and Sources/Catalog) (rejected: 5 tabs splitting Quality & Spend from Models; keeping Quests and Pipeline as separate top-level tabs).
- **Structured waits.** ✅ Persist structured wait metadata (`party`, `kind`, `pc`, `text`, `choices`) from `quest-core`'s existing `handBackWaits`/`waits` parsers on `pulls` and `quest_snapshots` so `Attention` separates Maintainer decisions (with options and recommended pick inline), Maintainer actions/PC steps, and outside/agent waits with zero heuristics (rejected: split plain-text arrays; plain text sorted only by ready vs draft).
- **Split view-scoped endpoints & hash routing.** ✅ Replace the monolithic `/dashboard/overview` and `/dashboard/models` reads with view- and repo-scoped endpoints (`/dashboard/attention`, `/dashboard/projects`, `/dashboard/project?repo=...`, per-subtab `/dashboard/models/*` and `/dashboard/system/*`) paired with hash URL routing, using expand-then-contract so intermediate commits on `main` keep the dashboard working until the final UI cutover removes the legacy endpoints (rejected: splitting only `/dashboard/models`; keeping existing monolithic endpoints).
- **Read-only deep links.** ✅ Keep the dashboard strictly `GET`-only behind Cloudflare Access as settled in [visibility](/quest/m0/visibility/README.md); triage stays in T3 Code and GitHub, with each Attention card showing decision options/recommended pick inline, 1-click GitHub links (PR/quest/Actions/Issues), and copyable CLI command hints (rejected: browser-local `localStorage` snooze/hide).
- **Zero-jank navigation.** ✅ Remove the sticky `#status` `"Updating…"` top bar that shifts the entire page downward on every tab switch; switch the active tab immediately on click, render cached views instantaneously with silent background refresh, show an in-place skeleton inside `<main>` only on uncached cold loads, and reserve `#status` strictly for real error notices.

## Related

- [Fix authenticated Chrome dashboard load stall and bootstrap errors](/quest/m0/visibility/dashboard-chrome-load.md) - touches `dashboard.js` and `server.ts`; redesign preserves its bootstrap watchdog and lazy `/live.js` import
- [Deploy the self-hosted kixel.quest and verify it end to end](/quest/m0/visibility/verify.md) - cutover verification and downstream deployment tracking
- [Contract the host-metrics wire to gate runs and cache savings once every sender has upgraded](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - retires legacy hourly host rollups
- [Live host metrics over MoQ](/quest/m1/live-hosts/README.md) - opt-in live hardware stream consumed by the dashboard
