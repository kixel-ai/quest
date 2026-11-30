# [L] Run integration tests on an in-process SQLite Workers shim

## Goal

~90% of `kixel.quest`'s integration suites run in-process on a `bun:sqlite` (or `node:sqlite`) Workers runtime shim in ~2-5s total, while a slim real `workerd` contract suite stays in default local `just check`.

## Plan

Decided 2026-11-28 (maintainer, `/quest-plan`), simplified 2026-11-29 after dropping the hosted Git forge:

- ✅ Build an in-process SQLite Workers shim to cut full integration test execution from ~440 CPU-s / >100s wall to ~2-5s (rejected: staying 100% on `workerd`).
- ✅ Keep a slim real `workerd` contract suite (`test/workers/`) running in default local `just check` on `src/` edits (rejected: moving all `workerd` out of local `just check`).

Design notes:

- **In-process Workers shim (`test/`):** `src/store.ts` already abstracts D1 and DO SQLite behind `Db`/`D1Database`. Provide a lightweight in-process `TestEnv` backed by in-memory `bun:sqlite` (or `node:sqlite`) for `env.DB` and each DO instance's `storage.sql`, in-memory `Map` for DO KV and `env.RAW` (`R2Bucket`), in-memory `caches.default`, and a deterministic alarm runner, invoking `worker.fetch(req, env, ctx)` directly with zero `workerd` boot or IPC serialization. Use SQLite snapshot/serialize or `SAVEPOINT` rollback for sub-millisecond per-test resets.
- **Slim real `workerd` contract suite:** Keep a focused `workers` Vitest project (~10-15 tests) exercising real Cloudflare runtime bindings: `ASSETS`, `nodejs_als`, DO eviction (`evictAllDurableObjects`), alarm delivery, and real D1 migrations.

Verify parity by running the migrated suites cleanly and confirming the `workerd` contract suite still passes; report paired before/after wall time and CPU-seconds in the PR body.
