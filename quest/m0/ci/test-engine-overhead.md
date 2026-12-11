# [M] Eliminate quest test hashing, parsing, and worktree env-cache overhead

## Goal

Eliminate the repeated full-repo git scans, O(N²) `bun.lock` parsing, uncached glob regex compilation, worktree dev-shell env cache misses, and uncached-task `nix develop` multipliers inside `quest test` without weakening cache soundness, full-environment contracts for uncached tasks, or digest correctness.

Non-goals: skipping `cargo metadata` or `jsWorkspace()` before computing digests (they determine unit selection and digest inputs), dropping `cachedShellEnvironment`'s before/after `mbx setup --status` stability guard, changing `@kixel-ai/quest-core`'s task digest formula in ways that drop safety, or building a persistent daemon (owned by [Measure residual quest overhead to decide whether quest daemon earns its cost](/quest/m1/daemon.md)).

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit + PR #1790 review fixes):

- ✅ Isolate `quest test` engine/caching fixes into their own `[M]` quest independent of `gate` subprocesses and Nix packaging changes, preserving full cache soundness on worktree env sharing, `cache = false` caller environments, and Cargo config resolution.

Concrete fixes (`packages/cli/src/test.ts`, `packages/cli/src/task-cache.ts`, `packages/cli/src/js-workspace.ts`, `packages/core/src/core/risk.ts`, `packages/cli/src/disk-cache.ts`):

1. **Simple, sound worktree-shared dev-shell env caching (`task-cache.ts`, `test.ts`):**
   - Today `devShellEnvKey()` includes `canonicalTop` and caller `PATH`, so every git worktree and `land-watch-fix` temporary checkout misses the env cache and runs a cold `nix develop`.
   - Because `mkFlake`'s stock hook exports `QUEST_DEV_SHELL` from `$PWD` (`nix/mk-flake.nix:210-219`), strip `QUEST_DEV_SHELL` from the stored delta and set `QUEST_DEV_SHELL = top` when applying it. Then keep one simple soundness rule with no generic path-templating machinery: share the capture keyed on `drvPath` when the remaining delta contains no occurrence of `canonicalTop` and no `set.PATH` (only `prepend.PATH`); otherwise keep `canonicalTop` and/or caller `PATH` in the key so checkout-specific hooks (`CARGO_TARGET_DIR`, `PYTHONPATH`, reordered `PATH`) never cross-contaminate worktrees.
   - Keep both before/after `mbx setup --status` checks (`task-cache.ts:648, 657`) to guard against `mbx setup` running mid-capture; avoid running `nix develop` twice when a hook exports sensitive/ephemeral variables.
   - Reuse the already-captured shell delta for unkeyed Nix tasks (those reaching `inShell` at `test.ts:928`, keeping keyed prerequisites on their restricted environment) by applying the cached delta **over the caller's full environment** (preserving variables outside `CARRIED_VARIABLES` per `manifest.ts:151-155`), and keep live `nix develop` for shells whose capture is marked live-only.
   - Skip `inDevShell()` (`nix derivation show`) when no selected task runs via the `direct` path.
2. **Single-scan tree hashing, linear `bun.lock` parser, and precompiled globs (`test.ts`, `task-cache.ts`, `js-workspace.ts`, `risk.ts`, `disk-cache.ts`):**
   - Compute `treeFiles(top)` once at startup instead of re-spawning 5+ synchronous `git` processes (`ls-files`, `check-attr`, `diff-files`, `hash-object`) and re-running `jsWorkspace()` after every single passing task; keep one cheap publication-time check (statting read paths and checking untracked/new matching files once per completion batch) so mid-run edits never publish a stale digest.
   - Memoize filesystem discovery inside `cargoConfigs()` by `(top, resolvedCargoHome)` (keeping per-task env overrides like `CARGO_RESOLVER_LOCKFILE_PATH` outside the memo and re-statting at publication time), and parse the root `Cargo.toml` once per run.
   - Replace the O(N²) `text.slice(at + 1)` comma loop in `parseBunLock()` (`js-workspace.ts`) with a linear scanner.
   - Precompile glob `RegExp`s in `packages/core/src/core/risk.ts` instead of constructing a new `RegExp` on every `(unit, file, pattern)` call.
   - Await cache lookups concurrently in `test.ts`, and guard `diskCache.set()` against racing parallel full-directory `readdir`/`stat` scans when multiple tasks publish simultaneously.
3. **Verification:**
   - Unit tests covering: worktree env-cache hit for `mkFlake` shells (re-setting `QUEST_DEV_SHELL = top`), cache-key isolation when a hook exports another `canonicalTop`-derived path or `set.PATH`, `cache = false` tasks receiving full caller environment variables over the cached delta, per-task `CARGO_HOME` isolation in `cargoConfigs()`, linear `parseBunLock`, and concurrent `diskCache.set()` without duplicate directory scans.
   - Measure before/after CPU and wall time of a warm cached `quest test --tier gate` and record in PR `## Validation`.
