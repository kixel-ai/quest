# [S] Bound quest test worker fan-out by host concurrency and honor QUEST_WORKERS everywhere

## Goal

Prevent concurrent `quest test` invocations across multiple agents on the same host from oversubscribing CPUs and RAM:

1. **Host-aware `QUEST_WORKERS` budgeting (`packages/cli/src/ci/test.ts`, `scripts/test.ts`)**: stop handing each `quest test` process all of `availableParallelism()` regardless of other commands running on the host. Compute this run's worker budget by dividing `availableParallelism()` across *other* active commands in `Line("commands")` (excluding this run's own tickets so batches are never double-divided) when `QUEST_WORKERS` was not explicitly set by the caller, and cap per-JS-suite Bun worker fan-out at a measured scaling plateau so a single `packages/cli` batch (147 test files) cannot spawn 128 simultaneous Bun worker processes inside a `COMMAND_CPUS = 4` gate slot.
2. **Honor `QUEST_WORKERS` in every repository test runner (`packages/server/test/run.ts`, `quest.toml`, `packages/test-support/package.json`)**: clamp `--parallel=N` in `packages/server/test/run.ts` (used by both `@kixel-ai/quest-server` and `@kixel-ai/quest-e2e`) to `Math.min(N, QUEST_WORKERS)`, and route `[tests.test-scripts]` and `packages/test-support` through `scripts/package-test.ts` (tracking `scripts/package-test.ts` in their `quest.toml` inputs).

Non-goals: adding OS-level cgroup CPU quotas or thread-count caps for external tools inside `quest gate` (closed in [#2884](https://github.com/kixel-ai/quest/issues/2884)), changing `workerShare()`'s relative suite weights, adding light-task backfill ahead of memory-blocked heavy tickets (evaluated separately in [PR #2901](https://github.com/kixel-ai/quest/pull/2901)), or changing `quest.toml` schema syntax.

## Plan

Verified during a read-only resource and concurrency audit on 2026-12-28 on a 128-core host (`thisHost.slots = 64`, `COMMAND_CPUS = 4`):

- `packages/cli/src/ci/test.ts` (`workerLimit()` and `workerShare()`) takes raw `availableParallelism()` (`128`) whenever `QUEST_WORKERS` is unset and divides it only among batches inside the same `quest test` process. When an agent edits `packages/cli` and only `test-packages:@kixel-ai/quest-cli` misses cache, `scripts/test.ts` launches `--parallel=128` Bun workers inside one 4-CPU / 4-GiB gate slot. Across N concurrent agents this creates `N × availableParallelism()` process storms, tripping Linux CPU PSI stalls (`saturated` at `avg10 >= 40%`) that block other agents' admissions.
- Four repository test targets ignore `QUEST_WORKERS` altogether: `packages/server/package.json` (`--parallel=6`) and `tests/e2e/package.json` (`--parallel=5`) both invoke `packages/server/test/run.ts`, which forwards argv verbatim without reading `QUEST_WORKERS`; `packages/test-support/package.json` and `quest.toml`'s `[tests.test-scripts]` call `bun test` directly without `QUEST_WORKERS`.

Implementation details:

- **`packages/cli/src/ci/test.ts`:**
  - When `io.env.QUEST_WORKERS` is unset, count live admitted commands in `Line("commands")` **excluding tickets owned by this `quest test` process** (`owner.pid !== process.pid`, or tracked own ticket numbers) so an idle host running multiple local batches never divides `availableParallelism()` twice (`otherRunning + 1`). Compute the run's ceiling as `Math.max(1, Math.floor(availableParallelism() / (otherRunning + 1)))`, then let `workerShare()` divide that ceiling among this run's active/ready batches and cap each JS batch at a measured per-suite ceiling (benchmark `packages/cli` on this host to pick the wall-time plateau, e.g. 16–24 workers, and cite the measurement in the code comment). Preserve an explicit caller `QUEST_WORKERS` verbatim, and fall back to `availableParallelism()` when `io.gate` is stubbed in tests without a real `Line`.
- **`packages/server/test/run.ts`, `scripts/test.ts`, `packages/test-support/package.json`, `quest.toml`:**
  - In `packages/server/test/run.ts`: parse `process.env.QUEST_WORKERS` (positive integer). If argv includes `--parallel=<n>`, clamp it to `--parallel=${Math.min(n, workers)}`; if argv includes `--parallel`, replace it with `--parallel=${workers}`; otherwise prepend `--parallel=${workers}`.
  - In `scripts/test.ts`: cap the default Linux `--parallel` ceiling at the same measured plateau (overridable by an explicit trailing `--parallel=<n>` argument).
  - Route `packages/test-support/package.json` (`test` script) and `[tests.test-scripts]` (plus `[tests.test-scripts-cli]` if split) in `quest.toml` through `scripts/package-test.ts`, and add `scripts/package-test.ts` to `[tests.test-packages.unit_inputs]` for `"@kixel-ai/quest-test-support"` and to `paths` of `[tests.test-scripts]` (and `[tests.test-scripts-cli]` if present) so edits to `scripts/package-test.ts` select and re-key those tasks.
- **Verification:**
  - Add unit tests in `packages/cli/test/test-admission.test.ts` covering: (1) host-aware `QUEST_WORKERS` scaling when sibling processes hold admitted tickets in `Line("commands")`, (2) no double-division across this run's own multiple admitted batches on an idle host, and (3) explicit caller `QUEST_WORKERS` override preserved.
  - Add a unit test for `packages/server/test/run.ts` argument clamping under `QUEST_WORKERS` (e.g. `--parallel=6` with `QUEST_WORKERS=2` becomes `--parallel=2`; with `QUEST_WORKERS=10` stays `--parallel=6`).
  - Run `just check` and `just test`.

## Related

- [Issue #2884](https://github.com/kixel-ai/quest/issues/2884) - closed issue on external-tool oversubscription and burst dispatches
