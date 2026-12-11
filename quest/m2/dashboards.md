# [M] Production dashboards as a metrics source

## Goal

A repository can name production dashboards to watch (such as a private deployment's VictoriaMetrics/Prometheus endpoints) and `packages/server` polls their series into ClickHouse so production measurements appear in the same Grafana series views as CI metrics.

## Plan

Production dashboards stay in `m2` because they need a read-only dashboard token in `packages/server` querying external deployments into ClickHouse.

Kept from 2026-11-08 (maintainer, in kixel-ai/quest's `/quest-plan`):

- **A read-only token for dashboards.** ✅ A private deployment's VictoriaMetrics and Grafana sit on its monitor VM behind Cloudflare Access (rejected: SSH to the monitor; leaving dashboards for later).
- **Configured in the repository.** ✅ The repository lists what to watch (rejected: host config only; `AGENTS.md` prose).
- Before unparking, run `/quest-plan` to settle the exact `quest.toml` config format, query protocol (PromQL/VictoriaMetrics API), polling cadence, ClickHouse table schema, and target Grafana dashboard panels.

Tests: a seeded dashboard series is readable from the same metrics views as a CI series.

## Parked

- until [retire-cf-worker.md](/quest/m0/visibility/retire-cf-worker.md) lands and the `quest.toml` schema, query protocol, polling cadence, and ClickHouse/Grafana contract are settled via `/quest-plan` - parked 2026-12-10 when `m2/README.md` dropped its blanket `Required: m1` so this unscoped quest does not become prematurely ready

## Required

- [Retire the legacy Cloudflare D1/DO Worker and /forge client plumbing](/quest/m0/visibility/retire-cf-worker.md) - completes the `packages/server` ClickHouse cutover first
