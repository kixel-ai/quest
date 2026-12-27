# [S] Revert quest run, built-in recipes, and quest fmt --check worktree copying

## Goal

Revert [kixel-ai/quest#2769](https://github.com/kixel-ai/quest/pull/2769) (`quest run`, `[tasks.*]`, built-in `[recipes]`, and `quest fmt --check` detached-worktree copying) so `justfile` remains the interactive task runner, `quest.toml` stays focused on CI tests/setup, and `packages/cli` + `packages/core` drop ~1,350 lines of task-runner and recipe machinery.

Non-goals: reverting `mise` Windows toolchain caching ([#2689](https://github.com/kixel-ai/quest/pull/2689)) or changing `mise`/Cargo/`armv7` cache-key fixes (owned by [fix-mise-and-task-cache-keys.md](/quest/m0/audit-remediation/fix-mise-and-task-cache-keys.md)).

## Plan

Decided 2026-12-27 (maintainer, `/quest-plan` scope reset; see [2026-12-27-scope-reset-and-routing-config.md](/docs/decisions/2026-12-27-scope-reset-and-routing-config.md)):

- ✅ Revert `#2769` cleanly, keeping `justfile` and `pkgs.just` in `nix/mk-flake.nix` (rejected: keeping a thin `quest run` without `[recipes]`; retiring `justfile` across 12 downstream repositories).

Implementation:

- Revert commit `9f13800eb` (`#2769`), removing `packages/cli/src/ci/run.ts`, `packages/cli/src/commands/run.ts`, `packages/cli/test/run.test.ts`, `packages/core/test/manifest-recipes.test.ts`, the `[tasks.*]` / `[recipes]` expansion code in `packages/core/src/manifest.ts`, the detached-worktree `--check` copying in `packages/cli/src/ci/fmt.ts`, and `quest run` registration/schema/docs entries (`packages/cli/src/main.ts`, `llms.txt`, `docs/ci.md`, `docs/gate.md`, `docs/merge-queue.md`, `docs/nix.md`, `docs/windows.md`, `packages/cache/README.md`, `.github/workflows/gate-macos.yml`, `scripts/bench/test-bench.sh`, `scripts/release/gate-check.sh`).
- Restore the 3 `relayedByJust()` tests that `#2769` deleted from `packages/cli/test/gate-signals.test.ts` while `relayedByJust()` remains active in `packages/cli/src/sys/interrupt.ts`.
- Ensure no downstream files or tests reference `quest run` or `[recipes]`, and preserve `quest/m0/ci/quest-run-and-language-recipes.md`'s already-completed deletion from the scope-reset plan PR.
- Verification: `just check` (including `docs` and `quest-check`) and `just test` pass.

## Related

- [Fix mise caching boundary, non-Cargo cache keys, and armv7 remote cache skip](/quest/m0/audit-remediation/fix-mise-and-task-cache-keys.md) - handles the remaining non-`#2769` `mise` and cache-key fixes from the December 27 audit
