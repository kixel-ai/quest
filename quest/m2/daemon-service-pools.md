# [L] Add opt-in warm service pools to quest daemon

## Goal

Extend `quest daemon` with opt-in, repo-declared warm service pools (such as pre-migrated ClickHouse, PostgreSQL, `workerd`/Miniflare, or headless Chromium contexts) leased to tests over the local Unix socket and cleanly reset/truncated between runs, cutting integration-test startup CPU 5–10× without leaking state or orphan processes.

Non-goals: building this if [Conditionally implement quest daemon if residual overhead justifies it](/quest/m1/daemon.md)'s post-fix measurement decides not to ship `quest daemon`, sharing mutable state across concurrent tests without explicit per-lease isolation, or replacing dedicated migration/DDL schema tests that require fresh instances.

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit + PR #1790 tiebreaker recommendation):

- ✅ Defer warm DB/browser service pools to `m2` behind [Conditionally implement quest daemon if residual overhead justifies it](/quest/m1/daemon.md) (dropped if that measurement gate closes without shipping `quest daemon`; rejected: bundling service pools into `quest daemon` v1).

Implementation outline:

1. **Lease protocol (`quest daemon` + `quest service lease <kind>`):**
   - Declare poolable services with their `start`, `healthcheck`, `reset` (e.g., `TRUNCATE ALL TABLES` + drop query cache / `DROP SCHEMA` + re-seed), and `stop` hooks, keyed by schema/migration digest so any migration edit spawns a fresh pool automatically.
   - Lease exclusive access to one test process at a time (up to pool concurrency limit), automatically running `reset` on release or client disconnect/crash and reaping idle instances after a short TTL.
2. **Pilot & verification:**
   - Pilot on `kixel-ai/quest`'s `packages/server` ClickHouse suite and measure startup CPU/wall savings across repeated agent runs compared to per-process `sharedClickHouse()`.
   - Verify crash isolation (killing a test mid-query still resets or recycles the backend cleanly) and zero leaked child processes on daemon shutdown.

## Required

- [Conditionally implement quest daemon if residual overhead justifies it](/quest/m1/daemon.md) - provides the `quest daemon` Unix-socket lifecycle and go/no-go decision this builds on
