# [S] Measure residual quest overhead to decide whether quest daemon earns its cost

## Goal

Measure the residual per-run CPU and wall-clock overhead of `quest gate` and `quest test` after `gate-overhead`, `test-engine-overhead`, and `gate-slot-pool` land, and record an evidence-backed go/no-go decision on whether a persistent compiled-Bun `quest daemon` (and optional warm DB/browser service pools) earns its architectural complexity.

Non-goals: implementing `quest daemon` or warm service pools in this quest, or hosting the loopback/tailnet HTTP task cache inside a daemon. `quest cache serve` runs independently.

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit + PR #1790 tiebreaker rulings):

- ✅ **Measure before designing or building `quest daemon`:** trim this quest to an `[S]` post-fix measurement and drop speculative daemon / warm-service-pool designs (`daemon-service-pools.md` deleted) until observed post-fix numbers prove residual overhead warrants an `[L]` daemon (rejected: designing and building `quest daemon` unconditionally; keeping speculative service-pool quests in `m2`).
- **Go/no-go bar:** run rerunnable benchmarks across `kixel-ai/quest` and one large Rust+JS downstream (`moq-dev/moq` or `moq-dev/moq.pro`) measuring 10 consecutive warm `quest test --tier gate` runs and 20 concurrent `quest gate` invocations:
  - If residual `quest` wrapper/scan/admission overhead stays material (>250 ms median warm `quest test` overhead, >5% host CPU in `quest` wrapper/scan overhead, or >50 ms median slot handoff), open a `/quest-plan` PR for a compiled-Bun `quest daemon` sharing the authoritative file ledger across pinned `quest` versions (plus optional service pools if integration-test startup dominates).
  - Otherwise, record the measurements in the PR and close this quest with no daemon follow-up.


Measured 2026-12-12 on `bb18cf54` (macOS arm64, 15 CPUs, shared host at load 16-33; results in [#1882](https://github.com/kixel-ai/quest/pull/1882)): every bar is exceeded (warm `quest test` 0.42 s here and 2.0 s on `moq-dev/moq`, slot handoff 107-154 ms median), but process startup is only ~50 ms of it. The rest is in-process work a daemon would keep paying: per-unit input selection ([js-workspace-cache-overhead](/quest/m0/ci/js-workspace-cache-overhead.md)), the dev-shell drv cache keyed by checkout path ([#1885](https://github.com/kixel-ai/quest/issues/1885)), the 250 ms ledger poll ([#1886](https://github.com/kixel-ai/quest/issues/1886)), and moq's cache missing in every fresh worktree ([#1887](https://github.com/kixel-ai/quest/issues/1887)).

## Waiting

- Maintainer: The residual-overhead bars are exceeded, but process startup (which only a daemon removes) is ~50 ms; the rest comes from four in-process causes that already have owners. Should a `quest daemon` be planned?
  - No daemon; fix the four causes and close this quest (Recommended) - a daemon would save only ~50 ms per run and every cause has a targeted fix without new architecture
  - Plan a compiled-Bun quest daemon in its own PR - would also memoize git tree listing (~0.5 s on moq) across runs, at the cost of a persistent process and cross-version ledger sharing
  - Run /quest-advice on this PR - get an independent read before choosing
