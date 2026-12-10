# [M] Measure and post CI/merge-queue job resources, Nix/mbx signals, and stage timings

## Goal

Extend `packages/cli` (`quest ci run` / `quest ci post`) so merge-queue and CI jobs measure their own CPU, peak RAM, disk I/O, PSI stalls, Nix local builds vs substitutions, `mbx` hits/misses, and per-stage timings, and upload them to `POST /ingest/ci` using GitHub Actions OIDC with zero host secrets inside runner containers; dogfood it in this repository's `.github/workflows/queue-build.yml` and document the workflow snippet for downstream repositories.

Non-goals: modifying downstream repositories' workflows in this PR, changing merge-queue scheduling, or adding host-side container scrapers.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan`):

- ✅ Capture job-scope resources, Nix/mbx rebuild signals, and per-stage timings inside the CI job and pass them (via artifact or job output) to a separate trusted posting job that alone holds `id-token: write` and calls `quest ci post` (matching `.github/workflows/platform.yml`'s `build -> post` boundary), keeping both static host tokens and OIDC permissions off candidate build jobs everywhere (rejected: host-side runner cgroup collector only; hybrid two-writer join; granting `id-token: write` to candidate build jobs).
- Implementation guidance:
  - Reuse the existing resource measurement helpers (`packages/cli/src/gate.ts` / `host-runs.ts` and `nix-log.ts`). On Linux, wrap each measured invocation in its own ephemeral cgroup scope (e.g. `systemd-run --scope`, or read start/end counter deltas when scope creation is unavailable) so long-lived self-hosted runner cgroups never carry prior jobs' lifetime `memory.peak` or `cpu.stat` totals. Label readings as job-scope (noting that out-of-cgroup `nix-daemon` builder CPU is surfaced separately via Nix local-build counts and the host-level `nix` workload group).
  - Add a lightweight stage wrapper (`quest ci run --stage <name> -- <cmd>` writing to a shared `QUEST_CI_METRICS_DIR` file read by `quest ci post`) plus a `--stages <path>` input on `quest ci post` accepting a simple JSON/TSV stage table (so both `quest test --report` tasks and custom build runners plug in cleanly).
  - Capture Nix local build vs substitution counts and downloaded bytes by injecting `--log-format internal-json` when `quest ci run` wraps `nix` commands (reusing `packages/cli/src/nix-log.ts`), and record `mbx` hit/miss deltas only when a job-dedicated or configured `mbx` metrics endpoint is present (labeling shared-cache `/metrics` deltas as approximate, or omitting as `null` when unavailable).
  - Update `quest land watch` (`packages/cli/src/land-events.ts` / `land-watch.ts` / `land-queue.ts`) to emit the refreshed eligible/testing queue `snapshot` on `POST /ingest/queue` alongside transition events.
  - Wire `.github/workflows/queue-build.yml` in this repository so `build` records stage/resource metrics into a staged artifact or job output and `queue-build.yml`'s existing `report` job (which runs on `always()` with no candidate code) holds `id-token: write` and runs `quest ci post` without gating the required `Queue` check; document the same `build -> post` pattern for downstream repositories.
  - Remove the `Unsent` guard on the new `POST /ingest/ci` and `POST /ingest/queue` fields in `packages/server/test/wire.ts` once the server wait clears.

Tests: unit tests for isolated cgroup/delta resource measurement, Nix JSON log parsing, stage parsing, refreshed queue snapshots, and `quest ci post` payload construction in `test/`, plus round-trip ingest verification against `packages/server`.

## Waiting

- Host configuration: deploy the `packages/server` revision carrying [Merge queue timings, CI resource schema, multi-host senders, and queue stall health](/quest/m0/queue-visibility/server-queue-and-ci.md) and apply its ClickHouse migration on the visibility server host before merging this sender change (`server-skew`). Check with `quest query "SELECT name FROM system.columns WHERE database = 'quest' AND ((table = 'ci_runs' AND name = 'cpu_ms') OR table IN ('ci_stages', 'queue_snapshots'))"` that the new schema is live.

## Required

- [Merge queue timings, CI resource schema, multi-host senders, and queue stall health](/quest/m0/queue-visibility/server-queue-and-ci.md) - defines the `POST /ingest/ci` schema, ClickHouse tables, and dashboards this sender populates
