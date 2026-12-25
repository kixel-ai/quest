# [S] Prioritize queue gate, merge queue devShell entry, and enable remote task cache

## Goal

Eliminate CPU-pressure serialization and redundant dev-shell entry on `queue-build.yml`, drop the merge-queue fast-phase barrier while keeping fast-first phases locally, and enable `kixel-ai/quest`'s own public remote task cache with `ci = false` so workstations and CI runners reuse verified passes.

A 30-day audit on `origin/main` showed 52.6% of `queue.yml` `ci_runs` (220/418; 6/10 recent multi-task runs) serialized on `quest gate: waiting for CPU pressure to ease` (200 s vs 129 s median; 235 s vs 42 s on identical 12-task runs), `queue-build.yml` enters `.#default` twice (pulling ClickHouse on non-server candidates and running `bun install` twice), and `task_cache_events` had 0 remote hits across ~107 h/30 d of workstation test compute because `quest.toml` omits `task_cache = "public"`.

Non-goals: modifying `quest gate` admission rules (tracked in [gate-bounded-backfill.md](/quest/m0/gate-bounded-backfill.md), [gate-short-job-memory.md](/quest/m0/gate-short-job-memory.md), and [#2462](https://github.com/kixel-ai/quest/pull/2462)), generalizing `queue-build.yml` for `stable` (owned by [release-check-target.md](/quest/m0/ci/release-check-target.md)), or isolating JS test entry digests (tracked in [#2461](https://github.com/kixel-ai/quest/pull/2461)).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan`):
- ✅ Pass `--no-phases` in `queue-build.yml` alongside merging `Install dependencies` and `Check and test` into one `nix develop .#test` invocation, while keeping `phase = "fast" | "main"` for local `just gate` (rejected: keeping the `phase = "fast"` barrier in `queue-build.yml`, where 91% of candidates pass after local `just check`).
- ✅ Set `QUEST_GATE_PRIORITY: "1"` on `queue-build.yml`'s gate step so merge-queue candidates bypass FIFO queue, CPU budget, and PSI waits while preserving available-memory OOM checks (`packages/cli/src/ci/gate.ts:902,949,1111`; rejected: keeping normal `queue`-lane admission).
- ✅ Enable `task_cache = "public"` and repo-wide `ci = false` in `quest.toml` so workstations and CI runners share passes (rejected: per-task `ci = false` opt-in; keeping local-only caching).

Implementation:

- In `.github/workflows/queue-build.yml:121-129`:
  - Set `QUEST_GATE_PRIORITY: "1"` in the gate step's `env` (documented in `docs/gate.md:183` and already used by downstream `queue-build.yml` workflows) so merge-queue candidates bypass background-slice CPU-pressure waits.
  - Merge `Install dependencies` and `Check and test` into a single `quest ci run --stage gate` step running inside `nix develop .#test` (avoiding duplicate cold-commit eval, double `bun install`, and `.#default`'s ClickHouse pull on non-server candidates):
    ```sh
    "$RUNNER_TEMP/quest-base/bin/quest" ci run --stage gate -- \
      nix develop .#test --command bash -eo pipefail -c 'bun install --frozen-lockfile && just gate --base "$BASE" --fail-fast --no-phases'
    ```
  - Confirm `packages/cli/src/ci/ci-post.ts`, `packages/cli/test/ci-post.test.ts`, and `scripts/queue-build.test.ts` work cleanly when `stages.jsonl` records only the `gate` stage.
- In `quest.toml:6-16`:
  - Add `task_cache = "public"` and `ci = false` under `[repo]` (matching downstream public repositories; audited `packages/` and `tests/` confirm zero tests branch on `process.env.CI`, with only `packages/cli/src/telemetry/host-runs.ts:117` reading it for telemetry).
- Verification:
  - Run `quest test --explain-key` on representative tasks (such as `tsc`, `test-scripts`, and `test-packages`) with `CI=true` versus unset `CI` and verify identical digests.
  - Confirm `nix develop .#test --command bash -eo pipefail -c 'bun install --frozen-lockfile && just gate --base origin/main --fail-fast --no-phases'` runs cleanly.
  - Run `just check` (covering `actionlint`, `zizmor --offline .github`, and `quest-check`) and `just test`.

## Related

- [Unified Nix-backed CI runner, flake helper, and shared workflows](/quest/m0/ci/README.md) - shared `queue-build.yml` and remote task-cache contract
- [Uniform main/stable promotion, release-gate queue, and back-sync contract](/quest/m0/ci/release-check-target.md) - generalizes `queue-build.yml` for `stable`
- [Add bounded backfill around blocked heavy gate heads](/quest/m0/gate-bounded-backfill.md) - sibling gate scheduling quest
- [Normalize gate command families and stop short jobs from waiting on memory](/quest/m0/gate-short-job-memory.md) - sibling gate charge quest
- [Split package checks and speed up mk-flake eval](/quest/m0/ci-speed/mk-flake-eval-and-package-split.md) - sibling `quest.toml` change
