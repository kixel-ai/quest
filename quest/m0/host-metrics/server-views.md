# [L] Ingest host metrics and cache savings in kixel.quest, add /factory views, and supersede host-resource-telemetry

## Goal

Add `POST /host-metrics` ingestion and an authenticated transcript-preference sync endpoint in `packages/web`, derive compact hourly/daily host, command, wait-reason, and cache-savings rollup tables from immutable R2 raw logs, add `groupId` deduplication to `ShellGroup` and `hostMetrics`-gated exit status to `ShellCall` atomically across `packages/core`, `packages/cli`, and `packages/web` (preserving `shared`'s meaning and keeping ambiguous historical shared CPU out of deduplicated totals), render distilled Ops/Stats views on `/factory` with clearly labeled savings estimates (respecting baseline provenance and missing producer consent) vs raw hit/byte counts, and delete the superseded `quest/m0/insight/host-resource-telemetry.md`.

## Plan

Decided 2026-11-29 in the [host metrics epic](/quest/m0/host-metrics/README.md): ✅ sequence server ingestion, `SessionRecord` shell wire updates, preference sync, and `/factory` views after [kixel-ai/quest#1057](https://github.com/kixel-ai/quest/pull/1057) (monorepo merge), superseding `quest/m0/insight/host-resource-telemetry.md` so schema, CLI, ingestion, and views land atomically in the unified workspace.

Implementation guidance (agent's choices, revisit if needed):

- **Ingestion and raw log (`packages/web/src/`):**
  - Add `POST /host-metrics` validating payloads with `parseHostMetrics` from `packages/core`, authenticating with the existing bearer token (attributed to `sender` + `host`), appending raw JSON entries to the immutable R2 `posts` log, and deriving compact hourly/daily rollup rows (no unbounded raw JSON scans on page load). Survives `just rebuild`.
  - Feed **all** `HostMetricsUpload.gateRuns` (both agent and non-agent CI/land/manual runs) and `admitWaits` during `POST /host-metrics` ingestion and `just rebuild` into the unified command and wait-reason rollups, joining agent `gateRuns` to sessions/PRs by `(harness, session)` when present.
  - Add `groupId` to `ShellGroup` (deterministic hash of cgroup path + group start, leaving `shared: boolean`'s existing meaning unchanged) and optional `exit: number | null` to `ShellCall` across `packages/core`, `packages/cli`, and `packages/web` atomically (deploying the Worker parser before releasing the CLI). Gate `ShellCall.exit` strictly on `hostMetricsEnabled(env) === true` both at hook capture time (`hooks.ts`) and when serializing `POST /records` (`send.ts`, stripping `exit` to `null` on retries after opt-out). Store opted-in `ShellCall.exit` entries in a dedicated sidecar subdirectory `$XDG_STATE_HOME/quest/host-runs/exits/` (never inside the retained `$XDG_STATE_HOME/quest/calls/` log, and separate from top-level `host-runs/YYYY-MM-DD.jsonl` drained by `host-rollups.md`). In `send.ts`, do **not** pre-join exit statuses into in-memory `SessionRecord` objects before awaiting breakage/resend lookups: re-check `hostMetricsEnabled(env) === true` and join by `(harness, session, call)` from `host-runs/exits/` **at final serialization time right before posting**, so `quest setup --no-host-metrics` (which deletes the entire `host-runs/` tree immediately) invalidates pre-opt-out exit statuses even if the user opts out and back in while the sender is awaiting async lookups or stopped. During `POST /records` derivation and `just rebuild`:
    - Count `shell[].cpu` once per `groupId` on new records.
    - For historical records predating `groupId` that carry `shared: true`: deduplicate copies **only** when a proven common group boundary matches (identical `(firstStart, lastEnd, cpu)` within the same parent/child session tree); keep any remaining ambiguous historical `shared: true` records out of deduplicated totals and surface them in a separate `"historical shared (ambiguous)"` bucket so shared CPU is neither double-counted nor silently lost.
  - Add an authenticated preference-sync route (e.g., `POST /tokens/preferences`) and wire `quest setup --transcripts` / `--no-transcripts` in `packages/cli` to update the active token's transcript consent on the server in place. After a successful sync:
    - Update `login.json[url].transcripts` to match the confirmed server state.
    - When enabling `transcripts: true`, delete the cached refusal marker `$XDG_STATE_HOME/quest/records/transcripts-refused/<digest(url\0token)>` so `sendTranscripts` resumes immediately instead of staying suppressed after a prior 403.
- **Distilled `/factory` views (`packages/web/src/factory.tsx`):**
  - **Host health & saturation:** per-host CPU %, cgroup workload group shares (`gated`, `worktree`, `nix`, `other`, plus configured `agents`/`ci`/`land` when reported), RAM/swap/OOM headroom, PSI stalls (`cpu`/`mem`/`io`), disk free + cache sizes, network overlay vs physical RX/TX bytes, and saturation alerts, normalized by hardware spec (`HostSpec`), with per-host drill-downs.
  - **Compute & waits by command:** unwrapped command, `quest.toml` task/crate, and `justfile` recipe CPU-hours, peak RAM, I/O, PSI, failure waste, and `gate-queue` / `agent-admit` wait time broken down by `waitReason` (`load` vs `memory` vs `queue`), covering both agent and non-agent runs.
  - **Setup CPU & cost savings (clearly labeled with provenance):**
    - **Estimated CPU/wall savings** (explicitly labeled as estimates from the producing run): `quest run` hits broken down by lookup location (`hit-local` vs `hit-remote`) and baseline provenance (`local` vs `remote`, with opted-out producer hits counted as hits with `null` savings rather than fabricated timings), diff-skipped tasks (estimated from historical task median on the same OS/arch), and prompt-cache dollar savings derived from `cacheRead`.
    - **Raw hit and byte counts** (never fabricated into CPU-hours where no time baseline exists): configured `mbx-cache` action hits/misses/blobs, Nix/substituter path hits and bytes downloaded, and `/forge` index hits vs GitHub fallbacks.
- **Cleanup:**
  - Delete `quest/m0/insight/host-resource-telemetry.md` (fully superseded by this epic).

Tests: `POST /host-metrics` validates, stores in R2, derives hourly/daily host, command (`gateRuns` + `admitWaits`), and cache-savings rollups, and survives `just rebuild`; `ShellCall.exit` is stored under `host-runs/exits/` (never in `calls/` or top-level `host-runs/YYYY-MM-DD.jsonl`) and joined by `(harness, session, call)` in `send.ts` at final serialization time right before posting (never pre-attached across async breakage/resend awaits), so opting out deletes `host-runs/exits/` and toggling `hostMetrics` back on mid-pass or before sender restart never uploads pre-opt-out exit statuses, while retries after opt-out strip `exit` to `null`; `POST /records` deduplicates new `ShellGroup.groupId` CPU without altering `shared` semantics and separates ambiguous historical `shared: true` records from deduplicated totals; `POST /tokens/preferences` syncs transcript consent on the active token, updates `login.json`, and clears any cached `transcripts-refused` marker when re-enabling; `/factory` renders host saturation, command/wait-reason breakdowns (including non-agent `gateRuns`), and clearly labeled estimated savings (showing lookup location and provenance separately, and leaving opted-out producer hits without fabricated savings) vs raw hit/byte counts without scanning raw session JSON at render time; `quest check` passes with `host-resource-telemetry.md` removed.

## Waiting

- kixel-ai/quest: monorepo merge PR #1057 lands so `packages/web/` and `quest/m0/insight/host-resource-telemetry.md` live in this repository. Check that `packages/web/` exists on `main`.

## Required

- [Host rollups](/quest/m0/host-metrics/host-rollups.md) - defines `HostMetricsUpload` in core and sends hourly payloads from `quest records sender`

## Related

- [Sessions](/quest/m0/telemetry/sessions.md) - adds `host` and routing decisions to `SessionRecord`
- [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) - feeds remote task-cache hits and `TaskResult.resources` (`provenance: "remote"`) into the same savings rollups
