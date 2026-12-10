# Merge queue timing, job resource, and 5-minute fleet host visibility

## Goal

Give `kixel.quest` complete, near-real-time visibility into merge queue timings (queue wait, build/check duration, per-stage breakdown, live backlog and stalls), merge-queue and CI job resource consumption (CPU, peak RAM, disk I/O, PSI stalls, Nix local builds vs substitutions, and `mbx` hits/misses), multi-host queue senders, and 5-minute fleet host metrics with `ci`/`land` cgroup workloads separated out of `other`, surfaced in ClickHouse, Grafana (`Ops: CI & Queue` and `Ops: Hosts & Waits`), and `/api/health`.

Non-goals: changing merge queue scheduling or batching policy, fixing individual repositories' cold Nix/Rust builds, splitting host sampling out of `quest records sender` into a second daemon, or duplicating workstation `host_gate_runs` telemetry.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` after a merge queue backed up on cold Rust-in-Nix rebuilds with zero visibility into build durations, runner resource usage, or unconfigured secondary `quest land` hosts):

- **Capture & wire contract.** ✅ Extend `POST /ingest/ci` (`CiRun` + `quest ci post`) via GitHub Actions OIDC with optional per-job resource metrics (job-scope CPU, peak RAM, disk I/O, PSI), Nix built-vs-substituted counts/bytes, `mbx` hit/miss counters, and generic per-stage timings. Build jobs collect metrics and pass them via artifact to a separate non-blocking `post` job in `.github/workflows/queue.yml` (never inside the self-hosted `queue-build.yml` `report` job) running on an ephemeral runner (`ubuntu-latest` for public repos, isolated/ephemeral runner for private repos, matching `.github/workflows/platform.yml`) that alone holds `id-token: write`, keeping both static host tokens and OIDC permissions off candidate build jobs and persistent runner pools (rejected: host-side runner cgroup scraping only; hybrid two-writer join).
- **Alerting & anomaly visibility.** ✅ Add ClickHouse views and Grafana `Ops: CI & Queue` panels (p50/p95/max wait and build durations, live eligible/testing backlog and age, per-job resources, Nix local-build and `mbx`-miss signals, and regression highlighting) plus a degraded `/api/health` check backed by refreshed eligible/testing queue snapshots for sustained queue stalls, polled by the host-configuration health monitor (rejected: dashboards/`quest query` only; Grafana native alerting).
- **Multi-host queue senders.** ✅ Support comma-separated `person@host` entries in `QUEST_QUEUE_SENDER` so multiple `quest land` hosts confirm landings under distinct host identities (rejected: sharing one `quest land` token across hosts).
- **Fleet host metrics.** ✅ Upgrade existing `quest records sender` (`POST /ingest/host-metrics`) from 60-minute hourly flushes to 5-minute rollup buckets in a single `host_metrics` table (using `bucket_seconds` so 7d/30d views roll up without history gaps) with 5-minute resolution on `Ops: Hosts & Waits`'s 1-day view; host-specific `ci`/`land` cgroup prefixes stay in `telemetry.cgroupGroups` via host configuration (rejected: keeping hourly cadence only; extracting a second host-metrics daemon; skipping host-metrics changes; adding a second `host_metrics_5m` table).
- **Deploy ordering (`server-skew`).** Expand `packages/server` first with new optional wire fields under `Unsent`, verify deployment on the visibility server host, and only then emit them from `packages/cli` (`quest ci post` and `quest records sender`).

## Related

- [Opt-in host metrics and cache CPU-savings telemetry](/quest/m1/host-metrics/README.md) - establishes `host_metrics`, `WORKLOAD_GROUPS`, and `Ops: Hosts & Waits`
- [Add PR wall-clock waterfall, post-dismissal escape, and rulesVersion delta views](/quest/m0/visibility/lifecycle-and-rules-metrics.md) - covers macro PR lifecycle timing across stages
- [kixel-ai/dotfiles#838](https://github.com/kixel-ai/dotfiles/issues/838) - wires secondary land-host ingest, `ci`/`land` `cgroupGroups` prefixes on runner hosts, and full fleet `hostMetrics` coverage
