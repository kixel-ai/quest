# Merge queue timing and CI job resource visibility

## Goal

Give `kixel.quest` complete, near-real-time visibility into merge queue timings (queue wait, build/check duration, per-stage breakdown, live backlog and stalls), merge-queue and CI job resource consumption (CPU, peak RAM, disk I/O, PSI stalls, and Nix local builds vs substitutions), and multi-host queue senders, surfaced in ClickHouse, Grafana (`Ops: CI & Queue`), and `/api/health`.

Non-goals: changing merge queue scheduling or batching policy, fixing individual repositories' cold Nix/Rust builds, fleet host metrics (owned by [Delete CLI host/cache metrics and replace sender daemon](/quest/m1/slim-quest/slim-host-metrics-and-sender.md), which moves them to `prometheus-node-exporter` + `grafana-alloy`), or duplicating workstation `host_gate_runs` telemetry.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` after a merge queue backed up on cold Rust-in-Nix rebuilds with zero visibility into build durations, runner resource usage, or unconfigured secondary `quest land` hosts):

- **Capture & wire contract.** ✅ Extend `POST /ingest/ci` (`CiRun` + `quest ci post`) via GitHub Actions OIDC with optional per-job resource metrics (job-scope CPU, peak RAM, disk I/O, PSI), Nix built-vs-substituted counts/bytes, and generic per-stage timings. Build jobs collect metrics and pass them via artifact to a separate non-blocking `post` job in `.github/workflows/queue.yml` (never inside the self-hosted `queue-build.yml` `report` job) running on an ephemeral runner (`ubuntu-latest` for public repos, isolated/ephemeral runner for private repos, matching `.github/workflows/platform.yml`) that alone holds `id-token: write`, keeping both static host tokens and OIDC permissions off candidate build jobs and persistent runner pools (rejected: host-side runner cgroup scraping only; hybrid two-writer join).
- **Alerting & anomaly visibility.** ✅ Add ClickHouse views and Grafana `Ops: CI & Queue` panels (p50/p95/max wait and build durations, live eligible/testing backlog and age, per-job resources, Nix local-build signals, and regression highlighting) plus a degraded `/api/health` check backed by refreshed eligible/testing queue snapshots for sustained queue stalls, polled by the host-configuration health monitor (rejected: dashboards/`quest query` only; Grafana native alerting).
- **Multi-host queue senders.** ✅ Support comma-separated `person@host` entries in `QUEST_QUEUE_SENDER` so multiple `quest land` hosts confirm landings under distinct host identities (rejected: sharing one `quest land` token across hosts).
- **Deploy ordering (`server-skew`).** Expand `packages/server` first with new optional wire fields under `Unsent`, verify deployment on the visibility server host, and only then emit them from `packages/cli` (`quest ci post` and `quest land watch`).

Amended 2026-12-11 (maintainer, `/quest-run`): ✅ drop the 5-minute fleet host-metrics sender and server quests, since [Delete CLI host/cache metrics and replace sender daemon](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) deletes the CLI host-metrics collector and sender daemon for `prometheus-node-exporter` + `grafana-alloy` (rejected: dropping the sender only; keeping both).

Amended 2026-12-11 (maintainer, `/quest-run`, review round 1 ruling): ✅ keep the OIDC `post` design and reconcile it with [Delete CLI host/cache metrics and replace sender daemon](/quest/m1/slim-quest/slim-host-metrics-and-sender.md): `quest land` must not cancel a run whose only unfinished job is `post`, so landing never drops telemetry; job-scope resources come from `cgroupMetrics` in `packages/cli/src/supervise.ts`, which survives that quest; `mbx` hit/miss counters are dropped, since that quest deletes `cache-metrics.ts` and no other helper reads them, leaving Nix built-vs-substituted counts as the cold-rebuild signal (rejected: dropping the in-job resource pipeline; accepting the plan unchanged).

## Related

- [Delete CLI host/cache metrics and replace sender daemon](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - replaces the CLI host-metrics collector and sender daemon, so fleet host metrics are no longer part of this epic
- [kixel-ai/dotfiles#838](https://github.com/kixel-ai/dotfiles/issues/838) - wires secondary land-host ingest for the comma-separated `QUEST_QUEUE_SENDER`
