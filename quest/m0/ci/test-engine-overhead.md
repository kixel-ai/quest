# [M] Eliminate quest test hashing, parsing, and worktree env-cache overhead

## Goal

Eliminate the repeated full-repo git scans, O(N²) `bun.lock` parsing, uncached glob regex compilation, worktree dev-shell env cache misses, and uncached-task `nix develop` multipliers inside `quest test` without weakening cache soundness or digest correctness.

Non-goals: skipping `cargo metadata` or `jsWorkspace()` before computing digests (they determine unit selection and digest inputs), changing `@kixel-ai/quest-core`'s task digest formula in ways that drop safety, or building a persistent daemon (owned by [Conditionally implement quest daemon if residual overhead justifies it](/quest/m1/daemon.md)).

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit + PR #1790 review split):

- ✅ Isolate `quest test` engine/caching fixes into their own `[M]` quest independent of `gate` subprocesses and Nix packaging changes, preserving full cache soundness on worktree env sharing and Cargo config resolution.

Concrete fixes (`packages/cli/src/test.ts`, `packages/cli/src/task-cache.ts`, `packages/cli/src/js-workspace.ts`, `packages/core/src/core/risk.ts`, `packages/cli/src/disk-cache.ts`):

1. **Sound worktree-shared dev-shell env caching (`task-cache.ts`, `test.ts`):**
   - Today `devShellEnvKey()` includes `canonicalTop` and caller `PATH`, so every git worktree and `land-watch-fix` temporary checkout misses the env cache and runs a cold `nix develop`.
   - Share captures keyed on `drvPath` **only when safe**: if the captured env delta contains no occurrence of `canonicalTop` (or every occurrence of `canonicalTop` in exported values is templated and rebased at exec time) and contains no `set.PATH` (only `prepend.PATH`), store and reuse it across checkouts; otherwise keep `canonicalTop` and/or caller `PATH` in the key so checkout-specific hooks (`CARGO_TARGET_DIR`, `PYTHONPATH`, reordered `PATH`) can never cross-contaminate worktrees.
   - Avoid spawning `mbx setup --status` twice on cache miss or running `nix develop` twice when hooks export sensitive/ephemeral variables.
   - Reuse the already-captured dev-shell environment for uncached Nix tasks (`cache = false`) instead of spawning a fresh `nix develop <top> --command ...` per task.
   - Skip `inDevShell()` (`nix derivation show`) when no selected task runs via the `direct` path.
2. **Single-scan tree hashing, linear `bun.lock` parser, and precompiled globs (`test.ts`, `task-cache.ts`, `js-workspace.ts`, `risk.ts`, `disk-cache.ts`):**
   - Compute `treeFiles(top)` once at startup instead of re-spawning 5+ synchronous `git` processes (`ls-files`, `check-attr`, `diff-files`, `hash-object`) and re-running `jsWorkspace()` after every single passing task; keep one cheap publication-time check (statting read paths and checking untracked/new matching files once per completion batch) so mid-run edits never publish a stale digest.
   - Memoize `cargoConfigs()` by `(top, resolvedCargoHome)` (respecting per-task `CARGO_HOME` overrides in keyed/pass/task environments) with a stat check at publication time, and parse the root `Cargo.toml` once per run.
   - Replace the O(N²) `text.slice(at + 1)` comma loop in `parseBunLock()` (`js-workspace.ts`) with a linear scanner.
   - Precompile glob `RegExp`s in `packages/core/src/core/risk.ts` instead of constructing a new `RegExp` on every `(unit, file, pattern)` call.
   - Await cache lookups concurrently in `test.ts`, and guard `diskCache.set()` against racing parallel full-directory `readdir`/`stat` scans when multiple tasks publish simultaneously.
3. **Verification:**
   - Unit tests covering: worktree env-cache hit for checkout-independent hooks, cache-key isolation when a hook exports a `canonicalTop`-derived path or `set.PATH`, per-task `CARGO_HOME` isolation in `cargoConfigs()`, linear `parseBunLock`, and concurrent `diskCache.set()` without duplicate directory scans.
   - Measure before/after CPU and wall time of a warm cached `quest test --tier gate` and record in PR `## Validation`.
