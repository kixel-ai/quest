# [L] Implement quest daemon for in-memory tree hashing and event-driven gate admission

## Goal

Ship a compiled-Bun `quest daemon` Unix-socket server (socket-activated via `systemd --user` on Linux or lazy-spawned on demand elsewhere, with transparent in-process fallback when `--no-daemon` or unreachable) that holds warm in-memory filesystem-watched repository file hashes for `quest test` and runs event-driven `quest gate` slot-pool admission without lockfile CAS spin-loops or per-gate polling timers.

Non-goals: serving the loopback/tailnet HTTP task cache (separate child quest in this epic), managing warm DB/browser service pools ([Warm service pools in quest daemon](/quest/m2/daemon-service-pools.md)), or changing `quest gate`'s slot-pool memory/priority policy defined in [Replace quest gate heuristics with a finish-first slot pool](/quest/m1/gate-slot-pool.md).

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit):

- ✅ Run `quest daemon` as a subcommand of the shipped compiled `quest` binary sharing `packages/core` and `packages/cli` directly, with transparent fallback to the existing in-process path if the daemon is disabled (`QUEST_DAEMON=0`) or unreachable (rejected: a standalone Rust binary duplicating `quest.toml`/hashing/gate logic).

Implementation design (`packages/cli/src/daemon.ts`, `packages/cli/src/gate.ts`, `packages/cli/src/test.ts`, `packages/cli/src/task-cache.ts`, `packages/cli/src/main.ts`):

1. **Daemon lifecycle & client protocol:**
   - Listen on a per-UID Unix domain socket under `${XDG_RUNTIME_DIR:-/tmp}/quest-<uid>/daemon.sock` (mode `0o600`; named pipe on Windows if supported, else transparent in-process fallback).
   - Support both `systemd --user` socket activation (`LISTEN_FDS`) and automatic lazy-spawn with idle shutdown timeout (e.g. 15 min idle when no active gates or watches remain).
   - Version-check the daemon build digest on connect: if a newer `quest` binary connects to a stale idle daemon, cleanly drain and restart it rather than speaking mismatched protocols.
2. **In-memory watched tree & digest service for `quest test`:**
   - Maintain per-checkout watched file maps (via Linux `inotify` / `fs.watch` + git index/HEAD mtime tracking) holding tracked/unignored paths and cached blob/content hashes, invalidated incrementally on file writes or index updates and evicted on LRU/inactivity.
   - Expose a fast RPC (`treeSnapshot(top)`) so `quest test` obtains `treeFiles(top)` and `jsWorkspace` / `cargoConfigs` snapshots in <5 ms instead of spawning `git ls-files` + `git check-attr` + `diff-files` on every run.
   - Always fall back to a fresh full scan on watcher overflow (`IN_Q_OVERFLOW`) or unsupported platforms so stale hashes can never poison a cache key.
3. **Event-driven `quest gate` slot-pool admission:**
   - Move the finish-first slot pool and cgroup memory-floor accounting from [Replace quest gate heuristics with a finish-first slot pool](/quest/m1/gate-slot-pool.md) into `quest daemon` when running: clients connect over the Unix socket, send their reservation/priority (`land`, `finish`, `start`), and block on a single socket message for admission instead of competing in a `linkSync` CAS spin-loop or polling every 500ms/5s.
   - On client disconnect or scope exit, release the slot immediately and wake the highest-priority waiting client in <1 ms; retain process-tree supervision (`systemd-run --scope` / process group / Job Object) and exact `HostGateRun` / `waits/*.jsonl` logging.
4. **Verification:**
   - Unit and integration tests covering lazy spawn, version-mismatch restart, `IN_Q_OVERFLOW` fallback, file-edit invalidation correctness against cold `treeFiles(top)` (differential test verifying identical digests), instant slot handoff under 20 concurrent `quest gate` clients, crash recovery when a client is `SIGKILL`ed mid-run, and transparent fallback when `QUEST_DAEMON=0`.
   - Measure before/after CPU and wall latency on 10 back-to-back `quest test` and concurrent `quest gate` runs and record in PR `## Validation`.

## Required

- [Eliminate quest test, gate, and mkFlake per-run CPU overhead](/quest/m0/ci/engine-overhead.md) - establishes the clean single-scan `treeFiles` and dev-shell caching semantics `quest daemon` accelerates
- [Replace quest gate heuristics with a finish-first slot pool](/quest/m1/gate-slot-pool.md) - defines the finish-first memory-bound slot-pool admission model `quest daemon` serves
