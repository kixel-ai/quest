# [L] Conditionally implement quest daemon if residual overhead justifies it

## Goal

Measure the residual per-run overhead of `quest gate` and `quest test` after `gate-overhead`, `test-engine-overhead`, and `gate-slot-pool` land, and only if measured residual overhead justifies an `[L]` daemon, ship a compiled-Bun `quest daemon` Unix-socket helper (with the existing file ledger kept authoritative across all `quest` versions and Watchman-style cookie sync for inotify tree snapshots) to cut repeated cold-start and scan latency to <5 ms.

Non-goals: hosting the loopback/tailnet HTTP task cache inside `quest daemon` (decoupled into standalone [Serve the loopback and tailnet HTTP task cache via quest cache serve](/quest/m0/ci/task-cache-serve.md) in `m0`), introducing a second language (such as Rust) into `kixel-ai/quest`, replacing the shared file ledger with a daemon-only admission pool, or managing warm DB/browser service pools in v1 (deferred to [Add opt-in warm service pools to quest daemon](/quest/m2/daemon-service-pools.md)).

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit + PR #1790 tiebreaker recommendation):

- ✅ **Decouple HTTP task cache into `m0` and gate `quest daemon` behind post-fix measurements:** measure residual per-run CPU and wall overhead on 10 consecutive warm `quest test` and concurrent `quest gate` runs after `gate-overhead`, `test-engine-overhead`, and `gate-slot-pool` land. Proceed with implementing `quest daemon` only if residual overhead remains material (for example, >250 ms median warm `quest test` overhead or >5% host CPU in `quest` wrapper/scan overhead); otherwise delete this quest and [Add opt-in warm service pools to quest daemon](/quest/m2/daemon-service-pools.md) (rejected: building `quest daemon` unconditionally before measuring post-fix residuals; coupling always-on HTTP task caching to per-UID daemon restarts).
- ✅ **Compiled Bun subcommand (`quest daemon`) sharing `packages/core` and `packages/cli`** if the go/no-go passes, with transparent in-process fallback when `QUEST_DAEMON=0` or unreachable (rejected: standalone Rust daemon).

Implementation design (only if go/no-go passes; `packages/cli/src/daemon.ts`, `packages/cli/src/gate.ts`, `packages/cli/src/test.ts`, `packages/cli/src/task-cache.ts`, `packages/cli/src/main.ts`):

1. **Daemon lifecycle & client protocol:**
   - Listen on a per-UID Unix domain socket under `${XDG_RUNTIME_DIR:-/tmp}/quest-<uid>/daemon.sock` (mode `0o600`; transparent in-process fallback on Windows or when `QUEST_DAEMON=0`).
   - Support both `systemd --user` socket activation (`LISTEN_FDS`) and automatic lazy-spawn with idle shutdown timeout (e.g. 15 min idle when no active gates or watches remain).
   - Version-check the daemon build digest on connect: drain and restart an idle daemon on mismatch; if gates are active, fall back cleanly to in-process execution on the same shared ledger.
2. **Sound in-memory watched tree & digest service (`treeSnapshot(top)`):**
   - Maintain per-checkout watched file maps (via Linux `inotify` / `fs.watch`) holding tracked/unignored paths and cached blob/content hashes, invalidated incrementally and evicted on LRU/inactivity.
   - **Prevent stale-hash races:** require a Watchman-style cookie sync before answering every `treeSnapshot(top)` (write a unique temp cookie inside the checkout and await its watcher event so all prior writes in the kernel event queue are drained), and re-stat `.git/index` and `HEAD` on every snapshot. Always fall back to a fresh full scan on `IN_Q_OVERFLOW` or unsupported platforms.
3. **Single authoritative admission ledger (zero split-brain across pinned `quest` versions):**
   - Keep the existing shared file ledger (`claimDirectory()`) authoritative for both daemon-backed and in-process/older-pinned `quest gate` clients so concurrent checkouts pinning different `quest` versions never double-admit host memory or slots.
   - Use `quest daemon` strictly to publish/read the shared ledger and deliver instant (<1 ms) Unix-socket wakeups when slots free, eliminating polling timers while keeping one admission state.
4. **Verification:**
   - Record the go/no-go measurement first; if building, add tests covering Watchman cookie sync under immediate edit-then-`quest test` bursts, differential digest equivalence against cold `treeFiles(top)`, `IN_Q_OVERFLOW` fallback, mixed daemon + `QUEST_DAEMON=0` clients sharing one ledger without over-admission, `SIGKILL` recovery, and version-mismatch fallback/restart.

## Required

- [Eliminate quest gate per-invocation subprocess overhead](/quest/m0/ci/gate-overhead.md) - must land first so residual gate overhead is measured accurately
- [Eliminate quest test hashing, parsing, and worktree env-cache overhead](/quest/m0/ci/test-engine-overhead.md) - must land first so residual test-engine overhead is measured accurately
- [Replace quest gate heuristics with a finish-first slot pool](/quest/m1/gate-slot-pool.md) - defines the slot-pool ledger model `quest daemon` accelerates
