# [S] Measure residual quest overhead to decide whether quest daemon earns its cost

## Goal

Measure the residual per-run CPU and wall-clock overhead of `quest gate` and `quest test` after `gate-overhead`, `test-engine-overhead`, and `gate-slot-pool` land, and record an evidence-backed go/no-go decision on whether a persistent compiled-Bun `quest daemon` (and optional warm DB/browser service pools) earns its architectural complexity.

Non-goals: implementing `quest daemon` or warm service pools in this quest, or hosting the loopback/tailnet HTTP task cache inside a daemon (already decoupled into standalone [Serve the loopback and tailnet HTTP task cache via quest cache serve](/quest/m0/ci/task-cache-serve.md) in `m0`).

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit + PR #1790 tiebreaker rulings):

- ✅ **Measure before designing or building `quest daemon`:** trim this quest to an `[S]` post-fix measurement and drop speculative daemon / warm-service-pool designs (`daemon-service-pools.md` deleted) until observed post-fix numbers prove residual overhead warrants an `[L]` daemon (rejected: designing and building `quest daemon` unconditionally; keeping speculative service-pool quests in `m2`).
- **Go/no-go bar:** run rerunnable benchmarks across `kixel-ai/quest` and one large Rust+JS downstream (`moq-dev/moq` or `moq-dev/moq.pro`) measuring 10 consecutive warm `quest test --tier gate` runs and 20 concurrent `quest gate` invocations:
  - If residual `quest` wrapper/scan/admission overhead stays material (>250 ms median warm `quest test` overhead, >5% host CPU in `quest` wrapper/scan overhead, or >50 ms median slot handoff), open a `/quest-plan` PR for a compiled-Bun `quest daemon` sharing the authoritative file ledger across pinned `quest` versions (plus optional service pools if integration-test startup dominates).
  - Otherwise, record the measurements in the PR and close this quest with no daemon follow-up.

## Required

- [Eliminate quest gate per-invocation subprocess overhead](/quest/m0/ci/gate-overhead.md) - must land first so residual gate overhead is measured accurately
- [Eliminate quest test hashing, parsing, and worktree env-cache overhead](/quest/m0/ci/test-engine-overhead.md) - must land first so residual test-engine overhead is measured accurately
- [Replace quest gate heuristics with a finish-first slot pool](/quest/m1/gate-slot-pool.md) - must land first so slot-pool handoff latency is measured accurately
