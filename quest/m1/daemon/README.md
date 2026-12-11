# Persistent host daemon (`quest daemon`)

## Goal

Replace cold per-invocation Bun startup, repeated `git` tree scans, lockfile CAS polling in `quest gate`, and external loopback/tailnet task-cache glue with one persistent per-host compiled-Bun `quest daemon` listening on a local Unix socket (plus token-gated loopback/tailnet HTTP for task caching), falling back transparently to in-process execution when the daemon is disabled or unavailable.

Non-goals: introducing a second implementation language (such as Rust) into `kixel-ai/quest`, deploying host systemd units (which live in host configuration), or managing repo-specific database/browser service pools in v1 (deferred to [Warm service pools in quest daemon](/quest/m2/daemon-service-pools.md)).

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit):

- ✅ **Compiled Bun `quest daemon` with 3 core v1 roles:** keep the daemon in TypeScript/Bun inside `kixel-ai/quest` sharing `packages/core` and `packages/cli` directly, covering (1) fs-watch/inotify repo tree & content-hash caching, (2) event-driven `quest gate` slot-pool admission, and (3) built-in loopback/tailnet `/tasks/{lookup,upload}` HTTP task caching, while deferring warm DB/browser service pools to `m2` (rejected: standalone Rust daemon duplicating hashing/manifest/gate logic; bundling DB/browser service pools into v1).

This epic finishes once the core Unix-socket daemon and its built-in loopback/tailnet task-cache HTTP server both land and are exercised end to end by `quest gate` and `quest test`.
