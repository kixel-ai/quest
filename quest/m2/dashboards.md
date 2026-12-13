# [M] Production dashboards as a metrics source

## Goal

A repository can name production dashboards to watch (such as a private deployment's VictoriaMetrics/Prometheus endpoints) and `packages/server` polls their series into ClickHouse so production measurements appear alongside CI metrics in the Quest dashboard.

## Plan

Production dashboards stay in `m2` because they need a read-only dashboard token in `packages/server` querying external deployments into ClickHouse.

Kept from 2026-11-08 (maintainer, in kixel-ai/quest's `/quest-plan`):

- **A read-only token for dashboards.** ✅ A private deployment's VictoriaMetrics and Grafana sit on its monitor VM behind Cloudflare Access (rejected: SSH to the monitor; leaving dashboards for later).
- **Configured in the repository.** ✅ The repository lists what to watch (rejected: host config only; `AGENTS.md` prose).
- Before starting, settle the exact `quest.toml` config format, query protocol (PromQL/VictoriaMetrics API), polling cadence, ClickHouse table schema, and target panels on the Performance tab.

Tests: a seeded dashboard series is readable from the same metrics views as a CI series.

## Waiting

- Maintainer: settle the `quest.toml` config format, query protocol (PromQL/VictoriaMetrics API), polling cadence, ClickHouse table schema, and target panels on the Performance tab (or drop this quest until ready to design) before starting.

## Required

- [Retire the legacy Cloudflare D1/DO Worker and /forge client plumbing](/quest/m0/visibility/retire-cf-worker.md) - completes the `packages/server` ClickHouse cutover first
