# [L] Ingest host metrics and cache savings in kixel.quest, add /factory views, and supersede host-resource-telemetry

## Goal

Add `POST /host-metrics` ingestion and an authenticated transcript-preference sync endpoint in `packages/web`, derive compact hourly/daily host, command, wait-reason, and cache-savings rollup tables from immutable R2 raw logs (including extracting non-shared `shell[].cpu` and extended `GatedRun` fields from `POST /records` without double-counting historical `shared: true` groups), render distilled Ops/Stats views on `/factory` answering host saturation, unwrapped command compute, wait reasons, and total CPU saved by cache layer, and delete the superseded `quest/m0/insight/host-resource-telemetry.md`.

## Plan

Decided 2026-11-29 in the [host metrics epic](/quest/m0/host-metrics/README.md): ✅ sequence server ingestion and `/factory` views after [kixel-ai/quest#1057](https://github.com/kixel-ai/quest/pull/1057) (monorepo merge), superseding `quest/m0/insight/host-resource-telemetry.md` so schema, ingestion, and views land atomically in the unified workspace.

Implementation guidance (agent's choices, revisit if needed):

- **Ingestion and raw log (`packages/web/src/`):**
  - Add `POST /host-metrics` validating payloads with `parseHostMetrics` from `packages/core`, authenticating with the existing bearer token (attributed to `sender` + `host`), appending raw JSON entries to the immutable R2 `posts` log, and deriving compact hourly/daily rollup rows (no unbounded raw JSON scans on page load). Survives `just rebuild`.
  - Update `POST /records` derivation and `just rebuild` to extract:
    - Extended `GatedRun` fields (`waitReason`, `peakMemBytes`, `io*`, `psi*`, `exit`, `task`, `crate`, `topPrograms`) across sessions and non-agent `host-runs`,
    - Non-shared `shell[].cpu` (excluding historical `shared: true` groups from attributed CPU totals and counting deduplicated `groupId` groups once).
  - Add an authenticated preference-sync route (e.g., `POST /tokens/preferences`) and wire `quest setup --transcripts/--no-transcripts` in `packages/cli` to update the active token's transcript consent on the server in place without requiring a fresh device login.
- **Distilled `/factory` views (`packages/web/src/factory.tsx`):**
  - **Host health & saturation:** per-host CPU %, cgroup workload group shares (`agents`, `gated`, `ci`, `land`, `nix`, `t3`, `other`), RAM/swap/OOM headroom, PSI stalls (`cpu`/`mem`/`io`), disk free + cache sizes, network RX/TX bytes, and saturation alerts, normalized by hardware spec (`HostSpec`), with per-host drill-downs.
  - **Compute & waits by command:** unwrapped command, `quest.toml` task/crate, `just` recipe, and leaf binary (`topPrograms`) CPU-hours, peak RAM, failure waste, and `gate-queue` / `agent-admit` wait time broken down by `waitReason` (`load` vs `memory` vs `queue`).
  - **Setup CPU & cost savings:** CPU-hours, wall-hours, and estimated dollar/quota savings by layer (`quest run` local/remote task cache, diff-based path skipping, `mbx-cache`, Nix/`harmonia` cache, prompt cache from `cacheRead`, and `/forge` index hits) alongside total spend per merged PR.
- **Cleanup:**
  - Delete `quest/m0/insight/host-resource-telemetry.md` (fully superseded by this epic).
  - Note in PR `## Follow-ups` for `kixel-ai/dotfiles`: switch the weekly `host-tune` loop to `kixel.quest`'s host rollups and retire the local `below` recorder once live data is verified.

Tests: `POST /host-metrics` validates, stores in R2, derives hourly/daily rollups, and survives `just rebuild`; `POST /records` extracts non-shared `shell[].cpu` and extended `GatedRun` fields while excluding historical `shared: true` duplicates; `POST /tokens/preferences` syncs transcript consent on the active token; `/factory` renders host saturation, command/wait-reason breakdowns, and cache CPU-savings views without scanning raw session JSON at render time; `quest check` passes with `host-resource-telemetry.md` removed.

## Waiting

- kixel-ai/quest: monorepo merge PR #1057 lands so `packages/web/` and `quest/m0/insight/host-resource-telemetry.md` live in this repository. Check that `packages/web/` exists on `main`.

## Required

- [Host rollups](/quest/m0/host-metrics/host-rollups.md) - defines `HostMetricsUpload` in core and sends hourly payloads from `quest records sender`

## Related

- [Sessions](/quest/m0/telemetry/sessions.md) - adds `host` and routing decisions to `SessionRecord`
- [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) - feeds remote task-cache hits into the same savings rollups
