# [L] Replace packages/server custom UI with provisioned Grafana dashboards and JWT reverse proxy

## Goal

Delete `packages/server/src/ui/`'s hand-rolled HTML/CSS/JS/`uPlot` wireframe and dashboard cache, and replace it 100% with declarative Grafana dashboards backed by ClickHouse (`grafana-clickhouse-datasource`):

- **`packages/server` reverse proxy:** Keep `packages/server` as the single Cloudflare Tunnel ingress (`127.0.0.1:8080`). Reuse `access.ts` (extended to extract the verified email claim from `Cf-Access-Jwt-Assertion`) to strip any client-supplied auth-proxy header and reverse-proxy verified UI requests (and WebSocket upgrades if needed) to local `GRAFANA_URL` (e.g., `http://127.0.0.1:3000`) with the verified `X-WEBAUTH-USER` header. Keep `/webhooks/github`, `/ingest/*`, and `/api/query` unchanged.
- **Typed TypeScript Grafana dashboard generator (`packages/server/dashboards/`):** Author dashboards in typed TypeScript that emit Grafana provisioning JSON into `packages/server/dist/dashboards/` (built in `nix/server.nix` and shipped under `$out/share/kixel-quest/dashboards/`), covering:
  - **Overview:** Cross-repository pulse stats, Milestone progress & burndown, Quests (with `/design/theme.md` `XS`–`XL` rarity color + state value mappings and clickable GitHub links), Quiet claims, and Open PRs (with Grafana data links to PR Detail).
  - **Cost & Routing:** Daily spend, Spend by dimension, Model quality & cost, Reviewer returns, Quest lifetime cost, and PR lifetime cost.
  - **Bugs & Follow-ups:** Escaped bugs, Culprit rates, Finder attribution, Rework & reverts, Culprits & fixes, and PR review rounds.
  - **Ops: CI & Queue**, **Ops: Hosts & Waits**, and **Ops: Caches & Quota:** Three focused dashboards replacing `/ops`'s 17 vertically stacked panels.
  - **PR Detail:** Template-variable driven (`$repo`, `$pr`) dashboard linked from every PR row via Grafana data links, unifying a single PR's lifetime spend, benchmark measurements, review rounds, disputes, and culprits/fixes.
  - ClickHouse template-variable dropdowns (`$repo` including `Unattributed`, `$host` including quota-only hosts, `$milestone`, `$pr`, plus native Grafana time picker / `$days`) allowing custom exact values, proper Grafana unit formatting (`ms` durations, binary bytes, USD currency, percentages), and ClickHouse Explore for ad-hoc SQL.
- **SQL view compatibility:** Keep all ClickHouse `ui_*` and `v_*` views intact so `quest query` continues to work unchanged.

Non-goals: keeping a second custom HTML/React UI alongside Grafana; adding Jsonnet/Grafonnet to `flake.nix`; exposing Grafana directly to the tunnel without on-host `Cf-Access-Jwt-Assertion` verification; or gating DNS/webhook cutover on Grafana rollout.

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` reversing 2026-12-01's "no Grafana" choice after inspecting the live `packages/server` wireframe and superseding `#1637`'s `ui-design-system.md` and `ui-navigation-and-pr-view.md`):

- **Metrics rendering solution:** ✅ Switch to declarative **Grafana** with the official ClickHouse plugin (`grafana-clickhouse-datasource`), provisioned on the server host via NixOS (rejected: Rill Data; React + Vite + Tailwind v4 + shadcn/ui + ECharts; keeping `#1637`'s vanilla CSS + ECharts custom UI).
- **UI split:** ✅ **100% Grafana** — delete `packages/server/src/ui/`'s HTML, CSS, JS, `uPlot` dependency, and query cache completely; render Overview, Cost & Routing, Bugs & Follow-ups, Ops sub-dashboards, and PR Detail all in Grafana (rejected: keeping a second tiny custom Quest/PR UI beside Grafana).
- **Dashboard authoring:** ✅ **Typed TypeScript generator** in `packages/server/dashboards/` emitting Grafana provisioning JSON at build time (packaged in `nix/server.nix`) with Bun tests executing every panel's SQL against ClickHouse `quest_ro` (rejected: plain hand-edited Grafana JSON files; Grafonnet/Jsonnet).
- **Auth & routing topology:** ✅ **`packages/server` reverse-proxies verified UI traffic to local Grafana** — keeps the single tunnel ingress (`127.0.0.1:8080`), reuses `Cf-Access-Jwt-Assertion` cryptographic verification on-host, and forwards the verified email header to Grafana `auth.proxy` on `127.0.0.1:3000` (rejected: direct `cloudflared` path routing to Grafana without on-host JWT verification).

Implementation guidance:

- **Reverse proxy (`packages/server/src/`):**
  - Extend `access.ts` to return the verified email/identity from `Cf-Access-Jwt-Assertion` (returning `null` on missing/invalid tokens) instead of a bare boolean.
  - When `CF_ACCESS_TEAM`, `CF_ACCESS_AUD`, and `GRAFANA_URL` are configured, verify Access on non-API routes, strip any incoming `X-WEBAUTH-USER` / `X-Forwarded-*` spoofed headers, inject the verified `X-WEBAUTH-USER`, and reverse-proxy to `GRAFANA_URL` (preserving method, path, query, safe headers, streaming body, and WebSocket upgrade if needed). When `GRAFANA_URL` is unset, return `404` on UI routes so headless/test setups keep working cleanly.
  - Delete `packages/server/src/ui/{app.ts,cache.ts,dashboard.css,dashboard.js,panels.ts}`, drop `uplot` from `packages/server/package.json`, and update stale links to `packages/server/src/ui/panels.ts` (including in `quest/m1/benchmark/README.md` and `quest/m1/host-metrics/README.md`).
- **Typed dashboard generator (`packages/server/dashboards/`):**
  - Keep a small, strict TypeScript builder (`packages/server/dashboards/`) with typed helpers for Grafana dashboard/row/panel/query/template-variable/override/data-link definitions (no heavy runtime dependencies), emitting deterministic provisioning JSON files under `packages/server/dist/dashboards/`.
  - Wire `bun run build:dashboards` into `nix/server.nix`'s `buildPhase` (replacing `dontBuild = true`) and install `packages/server/dist/dashboards` under `$out/share/kixel-quest/dashboards/` so the host-configuration repository's `services.grafana.provision.dashboards` points straight at it.
  - Use ClickHouse datasource UID `"clickhouse"` (`grafana-clickhouse-datasource`) consistently across all generated panels and template variables so provisioning stays declarative and portable.
  - Apply `/design/theme.md` size rarity colors (`XS` `#9ba5b4`, `S` `#4ade80`, `M` `#4da3ff`, `L` `#b98cff`, `XL` `#ff9a3c`) and semantic state/risk colors via Grafana value mappings while always keeping text labels visible.
  - Keep every panel's SQL read-only against ClickHouse `quest_ro` (reusing `ui_*` / `v_*` views) and ensure template variables (`$repo`, `$host`, `$milestone`, `$pr`) support `"All"` and custom exact values (including `Unattributed` and quota-only hosts).
- **Host provisioning:** Declarative `services.grafana` setup (`pkgs.grafanaPlugins.grafana-clickhouse-datasource`, `quest_ro` datasource, dashboard provisioning path, `auth.proxy`, and `GRAFANA_URL`) is tracked in the host-configuration repository and does not block landing this quest.

Tests: `packages/server/test/` verifies (1) reverse proxy rejects missing/invalid Access JWTs, strips client-spoofed `X-WEBAUTH-USER`, and forwards the verified email header and responses/errors cleanly to a fake upstream; (2) the TypeScript generator builds valid, deterministic Grafana JSON with unique UIDs and valid datasource/template-variable references; (3) every generated panel's ClickHouse SQL executes cleanly against ClickHouse `quest_ro` on a migrated & seeded store (with representative variable substitutions); and `nix/server-check.nix` verifies `$out/share/kixel-quest/dashboards/` builds cleanly.

## Related

- [Routing view: quality against cost for every cell](/quest/m0/insight/routing-view.md) - builds cost-vs-quality scatter/frontier Grafana panels in `packages/server/dashboards/`
- [Flatten cost dashboard ClickHouse views](/quest/m1/server-cost-view-latency.md) - cuts cold query latency behind the Grafana cost panels
