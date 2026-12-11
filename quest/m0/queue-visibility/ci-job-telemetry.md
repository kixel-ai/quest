# [M] Measure and post CI/merge-queue job resources, Nix rebuild signals, and stage timings

## Goal

Extend `packages/cli` (`quest ci run` / `quest ci post`) so merge-queue and CI jobs measure their own CPU, peak RAM, disk I/O, PSI stalls, Nix local builds vs substitutions, and per-stage timings, and upload them to `POST /ingest/ci` using GitHub Actions OIDC with zero host secrets inside runner containers; dogfood it in this repository's `.github/workflows/queue-build.yml` and document the workflow snippet for downstream repositories.

Non-goals: modifying downstream repositories' workflows in this PR, changing merge-queue scheduling, or adding host-side container scrapers.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan`):

- ✅ Capture job-scope resources, Nix rebuild signals, and per-stage timings inside the CI job and upload them as a metrics artifact for a separate non-blocking `post` job on an ephemeral runner (`ubuntu-latest` for public repos, isolated/ephemeral runner for private repos) that alone holds `id-token: write` and runs `quest ci post` from a trusted checkout (matching `.github/workflows/platform.yml`'s `build -> post` boundary), keeping both static host tokens and OIDC permissions off candidate build jobs and persistent self-hosted runner pools everywhere (rejected: host-side runner cgroup collector only; hybrid two-writer join; granting `id-token: write` to candidate build jobs or persistent self-hosted `report` jobs).
- Implementation guidance:
  - Read job-scope CPU, peak RAM, disk I/O, and PSI with `cgroupMetrics` in `packages/cli/src/supervise.ts` (which reads the scope's own `cpu.stat`, `io.stat`, memory, and `*.pressure` files and survives [Delete CLI host/cache metrics and replace sender daemon](/quest/m1/slim-quest/slim-host-metrics-and-sender.md)), never the `host-metrics.ts` or `cache-metrics.ts` samplers that quest deletes. On Linux, wrap each measured invocation in its own ephemeral cgroup scope (e.g. `systemd-run --scope`, or read start/end counter deltas when scope creation is unavailable) so long-lived self-hosted runner cgroups never carry prior jobs' lifetime `memory.peak` or `cpu.stat` totals. Label readings as job-scope (noting that out-of-cgroup `nix-daemon` builder CPU is surfaced separately via Nix local-build counts).
  - Add a lightweight stage wrapper (`quest ci run --stage <name> -- <cmd>` writing to a shared `QUEST_CI_METRICS_DIR` file read by `quest ci post`) plus a `--stages <path>` input on `quest ci post` accepting a simple JSON/TSV stage table (so both `quest test --report` tasks and custom build runners plug in cleanly).
  - Capture Nix local build vs substitution counts and downloaded bytes by injecting `--log-format internal-json` when `quest ci run` wraps `nix` commands (reusing `packages/cli/src/nix-log.ts`). Record no `mbx` hit/miss counters: no helper reads them once `cache-metrics.ts` is deleted, and Nix local-build counts already flag cold rebuilds.
  - Update `quest land watch` (`packages/cli/src/land-events.ts` / `land-watch.ts` / `land-queue.ts`) to emit the refreshed eligible/testing queue `snapshot` on `POST /ingest/queue` alongside transition events, re-posting it at least every 5 minutes even without a transition so the server can tell a live stalled queue from a stale snapshot.
  - Make `clear()` in `packages/cli/src/land-queue.ts` skip a run whose only unfinished job is `post` (listing the run's jobs before cancelling), so a landing never cancels the telemetry upload; it still cancels runs with any unfinished build job.
  - Wire `.github/workflows/queue-build.yml` and `.github/workflows/queue.yml` in this repository so `queue-build.yml`'s `build` uploads its metrics artifact (`always()` and a step-level `continue-on-error: true`, unlike `.github/workflows/platform.yml`'s upload, so an upload failure never fails the required `Queue` result), `queue-build.yml`'s `report` job and `queue.yml`'s `uses: queue-build.yml@main` permissions stay unchanged (`checks: write` only, no `id-token: write`), and a separate non-blocking `post` job in `.github/workflows/queue.yml` (on `ubuntu-latest`, `needs: build`, `if: always()`, holding `id-token: write` alone) downloads the artifact and runs `quest ci post` from a trusted checkout without gating the required `Queue` check. Document the same `build -> ephemeral post` pattern for downstream repositories (using `ubuntu-latest` for public repos and an isolated/ephemeral self-hosted runner for private repos).
  - Remove the `Unsent` guard on the new `POST /ingest/ci` and `POST /ingest/queue` fields in `packages/server/test/wire.ts` once the server wait clears.

Tests: unit tests for isolated cgroup/delta resource measurement, `clear()` sparing a run whose only unfinished job is `post`, Nix JSON log parsing, stage parsing, refreshed queue snapshots, and `quest ci post` payload construction in `test/`, plus round-trip ingest verification against `packages/server`.

## Waiting

- Host configuration: deploy the `packages/server` revision carrying [Merge queue timings, CI resource schema, multi-host senders, and queue stall health](/quest/m0/queue-visibility/server-queue-and-ci.md) and apply its ClickHouse migration on the visibility server host before merging this sender change (`server-skew`). Check that `quest query "SELECT count() FROM system.columns WHERE database = 'quest' AND (table, name) IN (('ci_runs', 'cpu_ms'), ('ci_stages', 'stage'), ('queue_snapshots', 'base'))"` prints `3`, so all three schema changes are live.

## Required

- [Merge queue timings, CI resource schema, multi-host senders, and queue stall health](/quest/m0/queue-visibility/server-queue-and-ci.md) - defines the `POST /ingest/ci` schema, ClickHouse tables, and dashboards this sender populates
