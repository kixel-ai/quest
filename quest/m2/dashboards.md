# [M] Production dashboards as a metrics source

## Goal

A repository can name production dashboards to watch, such as a private deployment's VictoriaMetrics, and Kixel Quest reads their series into the same store as CI metrics.
Their measurements appear in the same series views.

## Plan

Nightly triage was planned here, carried from the host service's `quest/m1/kixel-code/triage.md`, deleted in the earlier change.
Production dashboards stay here because they need a token and m1's forwarder. The auto-filer removal retains the simple metric series views.

Kept from 2026-11-08 (maintainer, in kixel-ai/quest's `/quest-plan`):

- **A read-only token for dashboards.** ✅ a private deployment's VictoriaMetrics and Grafana sit on its monitor VM behind Cloudflare Access (rejected: SSH to the monitor; leaving dashboards for later).
- **Configured in the repository.** ✅ It lists what to watch (rejected: host config only; `AGENTS.md` prose).
- Recommendation, for the implementer to confirm: the control plane holds the dashboard token and queries the dashboards itself, so no job holds it.

Tests: a seeded dashboard series is readable from the same metrics views as a CI series.

## Required

- [GitHub forwarder](/quest/m1/forwarder.md) - the pattern for holding the dashboard token in the control plane
