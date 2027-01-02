# [M] Diagnose and fix load-dependent per-test CPU budget inflation

## Goal

Eliminate the 6–10× load-dependent inflation of per-test CPU measurements in `packages/test-support/src/budget.ts` under full `just gate` parallelism on Linux (which causes false-red merge-queue failures on both ClickHouse-free CLI tests such as `review-second.test.ts:236`, `review-accept.test.ts:414`, and `shell-differential.test.ts:206` and server tests such as `clickhouse.test.ts:72`), while preserving a fail-closed regression guard against genuinely slow tests and keeping all isolation, migration, access-control, and reuse assertions intact.

Non-goals: blindly raising `CPU_BUDGET_MS` above `10_000` without root-cause proof, adding test retries, optimizing only `clickhouse.test.ts:72`, or deleting `budget.ts` unmeasured.

## Plan

Decided 2027-01-02 (orchestrator, `/quest-import` triage): ✅ plan `#3154` as an `m0` root-cause investigation and fix across `packages/test-support/src/budget.ts` and the test runners, because loaded Linux ARM64 merge-queue runs already fail unrelated PRs on ClickHouse-free CLI tests (`review-second.test.ts:236`: 18,970 ms vs ~1,900 ms isolated; `review-accept.test.ts:414`: 10,740 ms vs ~1,450 ms isolated; `shell-differential.test.ts:206`: 11,050 ms vs ~1,700 ms isolated) as well as `clickhouse.test.ts:72` (11,180 ms vs ~3,700 ms isolated) (rejected: blindly raising `CPU_BUDGET_MS`, which masks real slow tests; optimizing only `clickhouse.test.ts:72`, which leaves the CLI failures unaddressed; deleting `budget.ts` without measurement).

- **Decompose `/proc/self/stat` accounting (`packages/test-support/src/budget.ts:9-37`, `packages/test-support/src/preload.ts:43-50`):**
  - Split fields 14–17 of `/proc/self/stat` into separate `utime`, `stime`, `cutime`, and `cstime` deltas (in ms) alongside total CPU and wall time, reporting the breakdown on budget failure and under `QUEST_TEST_CPU=1`.
  - When profiling `packages/server/test/clickhouse.test.ts:72-101` (`packages/server/test/clickhouse.ts:42-154`), also separate parent vs. ClickHouse child phases (startup, concurrent migration, isolation assertions, reuse, teardown).
- **Reproduce and prove the root cause under real gate parallelism on Linux:**
  - Run `just gate` / `scripts/test.ts:51-67` (`JS_WORKER_CAP = 24` in `packages/cli/src/ci/workers.ts:3`) and `packages/server/test/run.ts:13-43` (`--parallel=6` in `packages/server/package.json:7`) with `QUEST_TEST_CPU=1` on a Linux host (ideally Linux ARM64; never load the host artificially with `stress-ng` or `stress`).
  - Use the `utime`/`stime`/`cutime`/`cstime` measurements to prove whether the 6–10× inflation is driven by:
    1. Kernel contention in `stime`/`cstime` (e.g., `clone`/`execve`/VFS/futex spinlocks across concurrent Bun workers spawning subprocesses);
    2. Cross-test child reaping attribution in `cutime`/`cstime` (e.g., an earlier test's child reaped inside a later test's hooks or `endTest` in `preload.ts:43-50`);
    3. Bun worker GC/JIT/thread-pool contention in `utime` under heavy parallel execution.
- **Fix the verified root cause cleanly:**
  - Implement the root-cause fix justified by the measurements without raising `CPU_BUDGET_MS` blindly or adding retries.
  - If the evidence shows `budget.ts`'s `/proc/self/stat` measurement or threshold itself must be redesigned or relaxed to remain load-independent, explicitly flag it as a gate-weakening decision with the full before/after `utime`/`stime`/`cutime`/`cstime` breakdown.
- **Verification:**
  - Add or update tests covering the decomposed CPU reporting, any fixed attribution/concurrency invariant, and a true over-budget fixture proving fail-closed behavior.
  - Run repeated full-parallelism Linux `just gate` passes confirming stable, load-independent CPU budgets for `review-second.test.ts:236`, `review-accept.test.ts:414`, `shell-differential.test.ts:206`, and `clickhouse.test.ts:72` with all assertions unchanged.

## Hosts

- linux - `packages/test-support/src/budget.ts` only reads `/proc/self/stat` on Linux, and reproduction requires full Linux gate parallelism (ideally Linux ARM64)

## Closes

- [kixel-ai/quest#3154](https://github.com/kixel-ai/quest/issues/3154) - ClickHouse lease isolation test can exceed the per-test CPU budget
