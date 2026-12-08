# [L] Redesign packages/server UI with Quest theme, ECharts, and Bun-bundled client

## Goal

Replace `packages/server/src/ui/`'s bare wireframe (`dashboard.css`, vanilla `dashboard.js`, `uPlot`) with a polished, Quest-themed observability UI: [design/theme.md](/design/theme.md) branding (`design/theme/logo.svg` favicon and header mark, rarity-coloured `XS`–`XL` size badges with text labels, amber `#ffc53d` accent), the slate light/dark semantic color system from `packages/web/src/ui/app.css` with a light/dark/system theme toggle, a Bun-bundled TypeScript client built in `nix/server.nix`, tree-shaken Apache ECharts for multi-series lines, stacked bars, confidence bands, and labeled scatter/frontier plots, human-readable unit formatting and structured badges (no raw `ms`, raw `bytes`, raw JSON strings, or raw snake_case headers), sortable tables, and a compact `"Query in CLI"` disclosure in each panel header.

Non-goals: adopting React, Preact, Solid, or Tailwind v4 in `packages/server`; reviving retired Cloudflare Worker features (inbox prompts, agent spawning, `/forge` proxy, alert hub, transcript uploads); changing ClickHouse view schemas; or gating DNS/webhook cutover on UI polish.

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan` fixing `kixel.quest`'s visual quality alongside cutover):

- **Sequencing:** ✅ Cut `https://kixel.quest` over first without waiting on the UI redesign, and ship the UI overhaul and new stats views in parallel in `m0` ahead of [end-to-end verification](/quest/m0/visibility/verify.md) closing `#1264` (rejected: holding DNS cutover until UI polish finishes; deferring UI overhaul and new stats to `m1`).
- **UI stack & visual system:** ✅ Keep thin Hono server-rendered shells with modular vanilla CSS (using `/design/theme.md` branding + `packages/web/src/ui/app.css`'s slate/amber semantic light-dark tokens) and a Bun-bundled TypeScript client (rejected: adding Preact/Solid/React + Tailwind v4 to `packages/server` and `nix/server.nix`; prototyping two throwaway visual/stack variants first).
- **Charting library:** ✅ Standardize `packages/server` on tree-shaken Apache ECharts (`echarts/core` with CanvasRenderer and only the chart/component modules used) so time-series, stacked bars, and [routing-view.md](/quest/m0/insight/routing-view.md)'s cost-vs-quality scatter/frontier plots with error bars share one interactive library (rejected: keeping `uPlot` + hand-rolled interactive SVG scatter/bar charts; Chart.js).

Implementation guidance:

- **Theme & layout (`packages/server/src/ui/`):**
  - Serve `design/theme/logo.svg` as both favicon and header brand mark; include `design/theme/logo.svg` in `nix/server.nix`'s fileset so packaged runs find it.
  - Port the semantic light/dark token architecture (`--canvas`, `--surface`, `--sunken`, `--line`, `--fg`, `--muted`, `--brand` amber `#ffc53d`, status tones `success`/`warning`/`danger`/`info`/`accent`, 8 color-blind-validated chart series colors, and `/design/theme.md`'s `XS`–`XL` size rarity colors) into modular CSS, plus a client-persisted `light`/`dark`/`system` toggle. Preserve the existing CSP's `script-src 'self'` (strict, no inline scripts) and `style-src 'self' 'unsafe-inline'` (`packages/server/src/ui/app.ts:126`, required by ECharts tooltip and legend inline styles), and add `img-src 'self'` so the same-origin logo and favicon load under `default-src 'none'`.
  - Replace the single-column wall of uniform boxes with clean visual hierarchy: sticky header with active route indicator, KPI summary strip on `/`, responsive card grid where appropriate, clear typography and spacing, and crisp empty/loading/error states.
- **Bun-bundled TypeScript client & Nix packaging (`packages/server/package.json`, `nix/server.nix`):**
  - Move client code to TypeScript under `packages/server/src/ui/client/`, bundled via `bun build` into `packages/server/dist/ui/` (also run in `nix/server.nix`'s `buildPhase`, replacing `dontBuild = true`, so production runs serve pre-built static assets with zero runtime bundling). Keep `tsc -p packages/server` type-checking the client sources cleanly.
  - Drop `uplot` from `packages/server/package.json` once ECharts replaces all panel charts.
- **ECharts visualization layer:**
  - Support multi-series line/area (replacing the clunky single-series `<select>` picker when series counts are small, with top-N + searchable legend/selector when high-cardinality like benchmarks), stacked bar charts, confidence/min-max bands, and scatter/frontier plots with error bars and click callbacks for drill-down.
  - Sync ECharts colors and axes dynamically with the active light/dark theme and resize smoothly via `ResizeObserver`.
- **Formatting, badges, and table ergonomics:**
  - Format columns by semantic unit: durations (`active_ms`, `wait_ms`, `observed_cpu_ms`, `mean_queue_ms`, `wait_seconds`) as readable units (`14s`, `3m 20s`, `2h 15m`), byte counts (`peak_ram_bytes`, `disk_free_bytes`, `io_*_bytes`, `downloaded_bytes`, `*_rx_bytes`, `*_tx_bytes`) as `KiB`/`MiB`/`GiB`, USD amounts with a compact `≥` / incomplete indicator + tooltip instead of `"at least $..."`, percentages, and compact relative timestamps with exact UTC title tooltips.
  - Render quest sizes (`XS`–`XL`), quest states (`ready`, `claimed`, `waiting`, `blocked`, `parked`, `scheduled`), risk tiers (`low`, `medium`, `high`), and review outcomes as styled text-bearing pills (never color-only per `/design/theme.md`), and render `waits_by_kind_ms` as readable key-value chips instead of a raw JSON string.
  - Replace raw snake_case headers with human-readable column labels, add client-side column sorting on numeric/text/date columns, and tuck `"Query in CLI"` (`quest query`) + data freshness (`Observed ...`) cleanly into each panel's header/toolbar instead of duplicating noisy footers.

Tests: `packages/server/test/ui.test.ts` and `packages/server/test/pages.test.ts` verify built asset serving (bundle, CSS, logo/favicon), CSP headers, value formatters (durations, bytes, currency completeness, wait badges), column sorting, and every existing panel route; `nix/server-check.nix` verifies the packaged server builds and serves the bundled client cleanly.

## Related

- [Routing view: quality against cost for every cell](/quest/m0/insight/routing-view.md) - reuses this ECharts scatter/frontier layer
- [Flatten cost dashboard ClickHouse views](/quest/m1/server-cost-view-latency.md) - cuts cold query latency behind the redesigned panels
