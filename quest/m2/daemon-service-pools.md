# [L] Add opt-in warm service pools to quest daemon

## Goal

Extend `quest daemon` with opt-in, repo-declared warm service pools (such as pre-migrated ClickHouse, PostgreSQL, `workerd`/Miniflare, or headless Chromium contexts) leased to tests over the local Unix socket and cleanly reset/truncated between runs, cutting integration-test startup CPU 5–10× without leaking state or orphan processes.

Non-goals: bundling service pools into `quest daemon` v1 (explicitly deferred until core file-hash + event-driven gate + task-cache HTTP ship), sharing mutable state across concurrent tests without explicit per-lease isolation, or replacing dedicated migration/DDL schema tests that require fresh instances.

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit):

- ✅ Defer warm DB/browser service pools to `m2` after `quest daemon` v1 proves out its core inotify tree cache, event-driven gate admission, and loopback/tailnet task-cache server (rejected: bundling service pools into `quest daemon` v1).

Implementation outline:

1. **Lease protocol (`quest daemon` + `quest service lease <kind>`):**
   - Declare poolable services with their `start`, `healthcheck`, `reset` (e.g., `TRUNCATE ALL TABLES` + drop query cache / `DROP SCHEMA` + re-seed), and `stop` hooks, keyed by schema/migration digest so any migration edit spawns a fresh pool automatically.
   - Lease exclusive access to one test process at a time (up to pool concurrency limit), automatically running `reset` on release or client disconnect/crash and reaping idle instances after a short TTL.
2. **Pilot & verification:**
   - Pilot on `kixel-ai/quest`'s `packages/server` ClickHouse suite and measure startup CPU/wall savings across repeated agent runs compared to per-process `sharedClickHouse()`.
   - Verify crash isolation (killing a test mid-query still resets or recycles the backend cleanly) and zero leaked child processes on daemon shutdown.

## Required

- [Implement quest daemon for in-memory tree hashing and event-driven gate admission](/quest/m1/daemon/core.md) - provides the `quest daemon` Unix-socket lifecycle and client disconnect tracking
