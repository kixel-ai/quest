# [M] Merge queue timings, CI resource schema, multi-host senders, and queue stall health

## Goal

Expand `packages/server` and `packages/core` so `QUEST_QUEUE_SENDER` accepts multiple comma-separated land daemons, `POST /ingest/ci` accepts optional per-job resource, Nix/mbx cache, and stage-timing fields (deploy-ordered ahead of CLI senders for `server-skew`), ClickHouse exposes merge-queue timing/backlog and CI run/stage views, Grafana's `Ops: CI & Queue` dashboard surfaces wait + build percentiles, live backlog, job resources, and cold-rebuild regressions, and `/api/health` degrades when a merge queue stalls or backs up.

Non-goals: emitting the new `POST /ingest/ci` fields from `packages/cli` (owned by [Emit CI job resources and stage timings](/quest/m0/queue-visibility/ci-job-telemetry.md)) or configuring host-side land-daemon tokens.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan`):

- ✅ Comma-separated `QUEST_QUEUE_SENDER` (`person@host,person@host`) in `packages/server/src/main.ts` and `packages/server/src/ingest.ts` so every `quest land` host confirms landings under its own host identity (rejected: sharing one land token across hosts).
- ✅ Extend `CiRun` / `CiUpload` (`packages/core/src/core/ci.ts`) with optional fields under `Unsent` (keeping older senders valid and passing `server-skew`):
  - Job resources on `run`: optional `cpuMs`, `peakMemoryBytes`, `ioReadBytes`, `ioWriteBytes`, `psiCpuMs`, `psiMemoryMs`, `psiIoMs`.
  - Rebuild/cache signals on `run`: optional `nixBuiltPaths`, `nixSubstitutedPaths`, `nixDownloadedBytes`, `mbxHits`, `mbxMisses`.
  - Stage timings on `CiUpload`: optional `stages?: CiStage[]` (`name`, `status`, `wallMs`, optional `cpuMs`, `peakMemoryBytes`, `nixBuiltPaths`, `mbxHits`, `mbxMisses`).
- ✅ Extend `POST /ingest/queue` (`packages/core/src/core/queue.ts`, optional under `Unsent` in `packages/server/test/wire.ts`) with a refreshed current-queue `snapshot` (eligible queued and active `testing` entries with `enqueuedAt`/`testingSince`, omitting PRs still waiting for human approval), so queue health neither pages during ordinary approval waits nor ages out when an unchanged stalled candidate emits no new transition.
- ✅ ClickHouse migration (`packages/server/migrations/`):
  - Add nullable resource and Nix/`mbx` columns to `ci_runs`, create `ci_stages` (`ReplacingMergeTree(ingested_at)`, keyed by `(repository, run_id, attempt, job, stage)`), and create `queue_snapshots` (`ReplacingMergeTree(at)`, keyed by `(repository_id, base)` storing one complete latest snapshot per repository and base, including empty snapshots so an emptied queue clears cleanly) for live queue health.
  - Add plain read-only views (flat query plans for `quest_grafana`, matching `0023_ui_views.sql` and `0024_flat_cost_views.sql`):
    - `ui_queue_timings`: per window (`1`, `7`, `30`), day/hour, repository (ID-resolved via `v_repository_lookup`), and `base`, reporting landed/dropped counts plus mean, p50, p95, and max for **both** queue wait and testing/build duration. Classify each transition's `duration_ms` by its observed previous state (`lagInFrame` over `(repository_id, base, number, candidate)` ordered by `at`): `queued -> testing` and `queued -> dropped` count toward queue wait, `testing -> landed` and `testing -> dropped` count toward build duration, and transitions with an unknown previous state are excluded from both distributions.
    - `ui_queue_backlog`: current eligible `queued` and active `testing` candidates per repository and `base` from the latest refreshed `queue_snapshots` (falling back gracefully when no snapshot has been posted yet), reporting queue depth, oldest eligible entry age, and active build elapsed time.
    - `ui_ci_runs` and `ui_ci_stages`: per window, repository, workflow, job (`ui_ci_runs`) and per stage (`ui_ci_stages`, carrying only stage-measured fields), reporting wall time (mean/p50/p95/max), job-scope CPU hours, peak RAM, disk read/write bytes, PSI stalls, Nix built vs substituted counts, `mbx` hit %, and anomaly flag (wall or CPU > 2x trailing 7-day median for the same `(repository, workflow, job)`, or unexpected local Nix builds when median `nix_built_paths = 0`).
- ✅ Grafana `Ops: CI & Queue` (`packages/server/dashboards/dashboards.ts` and `queries.ts`):
  - Replace/expand the single `queue` chart to show both wait and build durations (p50/p95/max) alongside landings/drops, add a live queue backlog table, add CI/queue job timing + job-scope resource + Nix/mbx cache tables and trend charts (highlighting flagged regressions and labeling in-job cgroup metrics as job-scope beside Nix build counts), and add a stage breakdown table.
- ✅ Queue stall/backlog health check (`packages/server/src/health.ts`):
  - Add a `queue` check to `/api/health` (configured via optional `QUEST_QUEUE_STALL_MINUTES`, default 60) that degrades when any eligible `queued` or active `testing` candidate in `ui_queue_backlog` has been stuck longer than the threshold, reporting the affected `(repository, base, number, state, ageMinutes)` entries so the host-configuration health poller (`kixel-quest-health`, which already polls `/api/health`) pages on stalls (rejected: dashboards only; Grafana native alerting).

Tests: unit and ClickHouse schema/ingest/skew/dashboard/health tests in `packages/server/test/` covering multi-sender `QUEST_QUEUE_SENDER`, optional `POST /ingest/ci` resource/stage ingest and `POST /ingest/queue` snapshot ingest with `server-skew` compatibility, `ui_queue_timings` previous-state classification (ensuring `queued -> dropped` never enters build percentiles), `ui_queue_backlog`, `ui_ci_runs`, `ui_ci_stages` views as `quest_grafana`, Grafana panel SQL interpolation, and `/api/health` degradation on a stalled eligible/testing candidate without paging on unapproved PRs.
