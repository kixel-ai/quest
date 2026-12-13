# [M] Subscribe the dashboard directly to private host broadcasts

## Goal

Overview and Performance show the latest authorized host measurements, their age and their history. A disconnected or absent host cannot look healthy.

## Plan

- ✅ Subscribe directly through moq.pro with independent host and consumer scopes (rejected relaying every update through the dashboard server). Authorize the requested subset against the existing Access identity and server-side inventory. Issue short-lived subscribe-only grants. Keep issuer and publisher credentials off the page, out of logs and out of public assets. Restrict browser connections to the configured project relay origins.
- Reuse the shared snapshot decoder and the MoQ JSON latest-state reader. Show expected hosts before the first sample, distinguish opt-out, missing, stale, unsupported and disconnected, and use observation age even for a newly replayed snapshot. Reconcile history and live values without double counting. Never substitute sender heartbeat for hardware freshness.
- Show CPU, RAM and free disk at a glance. Surface failed checks, low mounts and unexpected utilization changes in the attention list, with per-host trends, units, measured workload and source details on demand. Keep missing intervals visible. Close unused subscriptions on page teardown, renew grants and resume from current state.
- In a real browser, compare a live page and a second independent consumer against a deterministic publisher. Exercise denied host access, expiry, disconnect, resume and an unwatched tab. Verify historical views remain usable during a live outage.

## Required

- [Persist observed samples](/quest/m1/live-hosts/history.md) - history, coverage and identity contract
