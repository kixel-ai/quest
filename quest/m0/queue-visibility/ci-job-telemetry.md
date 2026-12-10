# [M] Measure and post CI/merge-queue job resources, Nix/mbx signals, and stage timings

## Goal

Extend `packages/cli` (`quest ci run` / `quest ci post`) so merge-queue and CI jobs measure their own CPU, peak RAM, disk I/O, PSI stalls, Nix local builds vs substitutions, `mbx` hits/misses, and per-stage timings, and upload them to `POST /ingest/ci` using GitHub Actions OIDC with zero host secrets inside runner containers; dogfood it in this repository's `.github/workflows/queue-build.yml` and document the workflow snippet for downstream repositories.

Non-goals: modifying downstream repositories' workflows in this PR, changing merge-queue scheduling, or adding host-side container scrapers.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan`):

- ✅ Capture job resources, Nix/mbx rebuild signals, and per-stage timings inside the CI job and post via existing OIDC-authenticated `POST /ingest/ci` (`quest ci post`), keeping 1:1 correlation with `ci_runs` and working across self-hosted and hosted runners without static host tokens (rejected: host-side runner cgroup collector only; hybrid two-writer join).
- Implementation guidance:
  - Reuse the existing cgroup/process resource measurement helpers (`packages/cli/src/gate.ts` / `host-runs.ts` and `nix-log.ts`) so Linux cgroup v2 (`cpu.stat`, `memory.peak`, `io.stat`, `*.pressure`) and macOS/Windows process-tree fallbacks stay in one place.
  - Add a lightweight job/stage wrapper (`quest ci run --stage <name> -- <cmd>` or recording into a shared `QUEST_CI_METRICS_DIR` file read by `quest ci post`) plus a `--stages <path>` input on `quest ci post` accepting a simple JSON/TSV stage table (so both `quest test --report` tasks and custom build runners like `moq-ops gates` plug in cleanly).
  - Read Nix local build vs substitution counts and downloaded bytes (from Nix log / store activity during the run, reusing `nix-log.ts`) and `mbx` hit/miss counters when `mbx` is present on the job (`mbx --version` / stats output or local metrics), omitting absent sources as `null`.
  - Wire `.github/workflows/queue-build.yml` in this repository to record stages and call `quest ci post` on `always()`, verifying live rows land in `ci_runs` and `ci_stages` on `kixel.quest`.
  - Remove the `Unsent` guard on the new `POST /ingest/ci` fields in `packages/server/test/skew.test.ts` once the server wait clears.

Tests: unit tests for resource/Nix/mbx/stage parsing and `quest ci post` payload construction in `test/`, plus round-trip ingest verification against `packages/server`.

## Waiting

- Host configuration: deploy the `packages/server` revision carrying [Merge queue timings, CI resource schema, multi-host senders, and queue stall health](/quest/m0/queue-visibility/server-queue-and-ci.md) and apply its ClickHouse migration on the visibility server host before merging this sender change (`server-skew`). Check `curl -sf https://kixel.quest/api/query` for `ci_stages` and `ci_runs.cpu_ms`.

## Required

- [Merge queue timings, CI resource schema, multi-host senders, and queue stall health](/quest/m0/queue-visibility/server-queue-and-ci.md) - defines the `POST /ingest/ci` schema, ClickHouse tables, and dashboards this sender populates
