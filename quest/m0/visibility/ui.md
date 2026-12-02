# [L] Thin visibility web UI for quests, milestones, cost, quality, and CI

## Goal

A single thin, fast custom web app in `packages/server` (Bun/Hono + lightweight client charting library, dark/light mode, desktop + mobile) renders all visibility views directly from ClickHouse views in <50ms, protected by Cloudflare Access with zero in-app OAuth or session management.

Non-goals: Grafana, WebSocket live-reload pushing full page re-fetches, interactive prompt answering or merge buttons (every item links straight to GitHub), or reading code diffs/transcripts.

## Plan

Decided 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md): ✅ single thin custom web app (Bun/Hono + client charts) for quests and metrics, with Cloudflare Access handling human auth on UI routes (and `packages/server` verifying the `Cf-Access-Jwt-Assertion` JWT on every UI and UI-JSON route while `/webhooks/github`, `/ingest/*`, and `/api/query` use Access Bypass with their own HMAC/OIDC/bearer auth) (rejected: Grafana + tiny custom quest UI; Grafana only).

Keep the frontend minimal and read-only, querying ClickHouse curated views (`v_*`) with standard JSON API endpoints + lightweight client charts (e.g., uPlot or Chart.js/ECharts; no 5k LOC of hand-written SSR SVG):

1. **Overview & Quests (`/`):**
   - Cross-repo pulse (merged PRs, total spend, escaped bugs, open waiting items over 1d / 7d / 30d).
   - **Quests & Milestones:** filterable by repo/milestone/state (`ready`, `claimed`, `waiting`, `blocked`), milestone progress bars and burndown charts (from `quest_snapshots`), quiet claims, open PRs by age, and clickable links directly to GitHub quest files and PRs.
2. **Cost & Model Routing (`/routing`):**
   - Spend over time by repo, role, harness, model, effort, and host; unclaimed spend vs attributed spend.
   - Per-PR and per-quest cost including follow-up `## Caused by` fix PRs.
   - `(size, model, effort)` quality vs. cost matrix: rounds, first-round findings, fixed vs refuted rates, shadow/reviewer ROI, and 7-day escaped-bug rates (covering [routing view](/quest/m0/insight/routing-view.md) and [reviewer ROI](/quest/m0/insight/operator-decisions-and-convergence.md)).
3. **Bugs & Follow-ups (`/quality`):**
   - Escaped bugs (`## Caused by`) over time, culprit rates by repo/model/risk tier, finder attribution, rework/revert trends, and drill-down table linking culprit and fix PRs on GitHub.
4. **CI, Queue & Hosts (`/ops`):**
   - `quest land` merge queue throughput, wait time, and drop reasons (from `queue_events`).
   - CI benchmark trends/regressions and JUnit test flake rates (`benchmarks`, `junit_results`).
   - Host resource utilization, gate/admit wait times, cache savings, and GitHub API quota headroom (`host_metrics`, `quota_samples`).
5. **SQL Explorer link / query helper:** read-only SQL scratchpad (or copyable `quest query` command for each chart) so any chart can be drilled into immediately.

Tests: HTTP/UI integration tests against seeded ClickHouse views verify every UI route enforces `Cf-Access-Jwt-Assertion`, returns 200 with accurate aggregates, renders empty/partial states cleanly, and keeps query latency well under 100ms.

## Waiting

- Maintainer: The live ClickHouse dashboards exceed the 50 ms populated-page target on a local seeded server. May the UI read periodically refreshed aggregates that show their observation time?
  - Refresh timestamped aggregates in ClickHouse (Recommended) - filter the prepared data at read time and disclose its age, including after a failed refresh.
  - Keep every read current - update the affected summaries on ingestion and account for replacement records, cross-repository fixes and clock-based windows.
