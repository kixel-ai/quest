# [M] Eliminate false cache hits in quest test, JS/Cargo workspace hashing, and mise checks

## Goal

Close the verified task-cache soundness holes across `packages/cli/src/ci/{task-tree,test,js-workspace,cargo-cache,task-cache,mise-problem,mise}.ts` and `packages/core/src/manifest.ts` where changing symlinks, JS/Cargo workspace configs, or patch files produces a false cache hit, while preserving the documented `QUEST_TIER`/`QUEST_BASE` cross-tier caching contract (`docs/caching.md:240-241`), backed by a differential mutation property suite.

Non-goals: dynamic command-derived task inputs (`#3007`), unit-scoped `after` (`#2832`), dev-shell caching (`/quest/m0/ci/fix-shell-cache-soundness-and-herd.md`), or splitting `ci/test.ts` and `core/manifest.ts` into sub-modules (`/quest/m1/cli-redesign/split-ci-test-and-manifest-monoliths.md`).

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ close all verified task-tree, JS-workspace, Cargo-config, and `mise` soundness holes and add a differential mutation property suite while keeping `QUEST_TIER`/`QUEST_BASE` unkeyed per `docs/caching.md:240-241` (rejected: keying `QUEST_TIER`/`QUEST_BASE` in `KeyMaterial`, which would invalidate every cached task on rebases and across `pr`/`gate` tiers).

- **Symlinks, manifest checks, and `test.ts` edge cases (`packages/cli/src/ci/task-tree.ts`, `packages/cli/src/ci/test.ts`, `packages/core/src/manifest.ts`):**
  - In `task-tree.ts:95-100` (`treeFiles`) and `test.ts` (`digestOf`), resolve symlinks inside a task's input set: if a symlink target escapes the unit's keyed inputs (untracked, gitignored, cross-package, or external), either hash the resolved target content or mark the task uncached rather than keying only on the symlink string. Scope the newline-filename guard (`task-tree.ts:105`) to files actually hashed for selected tasks instead of aborting unrelated runs.
  - Keep `QUEST_TIER` and `QUEST_BASE` out of `KeyMaterial` (`docs/caching.md:240-241`), and add a manifest validation warning/check when a cached task's `run` references `QUEST_TIER` or `QUEST_BASE` without `cache = false`.
  - Key `cargo metadata` discovery (`test.ts:693-733`) on effective task environment (including sibling `environment` and `--env`), and guard `GITHUB_STEP_SUMMARY`/`GITHUB_OUTPUT` writes (`test.ts:1596-1599`) when `QUEST_NIGHTLY_CHECKPOINT` is set outside GitHub Actions.
- **JS workspace dependency & config hashing (`packages/core/src/manifest.ts`, `packages/cli/src/ci/js-workspace.ts`):**
  - Add root `tsconfig.json` (and resolved `extends` targets) to `JS_SHARED` / JS unit inputs (`manifest.ts:44`), and hash `bun.lock` `patchedDependencies` patch files on disk.
  - Fix `linked()` (`js-workspace.ts:207-214`) to resolve `workspace:@scope/real@*` aliases and `file:`/`link:` local dependencies (including absolute path resolution), and fix `forTask()` (`js-workspace.ts:435-456`) to include task-level `inputs` and transitive `dirs`/`reads` from `unit_inputs`.
  - Tighten `scan()` (`js-workspace.ts:36-38,330-360`) to detect `tsconfig` `paths`, `package.json` `#imports`, and multi-argument `path.join(..., "..", ...)` / template-literal escapes (or mark uncached when dynamic/unresolved).
- **Cargo config, binary targets, and `mise` (`packages/cli/src/ci/{cargo-cache,task-cache,mise-problem,mise}.ts`):**
  - In `cargo-cache.ts:75-96,255-261`, hash referenced relative *and* absolute file/crate paths in `.cargo/config.toml` (`target`, `linker`/link-arg files, `cainfo`, `[patch.*]` `path`, `rustc-wrapper`) or mark uncached instead of keying only on directory names.
  - Fix `cargoIncludePaths()` (`cargo-cache.ts:294-301`) to return `null` on *any* `{ uncached }` result (not only `INCLUDE_LIMIT`) so diff selection fails closed.
  - Fix `LOCAL_KINDS` (`task-cache.ts:80,107-118`) so out-of-tree `[[bin]]` targets propagate to dependent crates (`CARGO_BIN_EXE_*`).
  - Fix `mise-problem.ts:83-89,127-134` (`movingRust` `$` anchor so `1.90.0-beta`/`-nightly` fail, reject empty `checksum: ""`, check `rust-toolchain.toml` for non-Cargo `core:rust`) and add a timeout + `AbortSignal` to `mise.ts:82-96` (`installing`).
- **Proof & verification:**
  - Add a `fast-check` cache-soundness differential test suite that mutates symlinks, root `tsconfig.json`, `bun.lock` patches, `workspace:` aliases, and `.cargo/config.toml` relative/absolute file targets, asserting that whenever a task's output changes, its digest changes (or caching is refused).
  - Run `just gate`.
