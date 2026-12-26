# [M] Add multi-arch platforms, composable includes, artifact handoff, and static platform planning to quest.toml

## Goal

Extend `quest.toml` (`packages/core/src/manifest.ts`, `packages/cli/src/ci/test.ts`, `packages/land/`, `packages/protocol/`) so one repository manifest drives multi-platform native CI without emulation or monolithic conflict magnets:

- **First-class architecture and platform targeting:** add `arch` (`aarch64`, `x86_64`, `armv7`) alongside `os` (`linux`, `macos`, `windows`), or shorthand `platforms = ["linux/aarch64", "linux/x86_64", "linux/armv7", "macos/aarch64", "windows/x86_64"]`, on `[repo]` (default platforms and `primary = "linux/aarch64"` when unset) and per task/setup step. Reject mixing `platforms` with `os`/`arch` on the same table and reject unsupported `(os, arch)` pairs (such as `macos/armv7`). Treat `linux/armv7` as native AArch32 execution on an AArch32-capable `aarch64-linux` host (probed via `setarch linux32 true`), keeping `nixSystem()` strictly `aarch64-linux`, `x86_64-linux`, and `aarch64-darwin` with no 32-bit Bun binary required.
- **Composable sub-manifests (`include`):** allow `[repo] include = ["rs/quest.toml", ...]` so monorepos split task definitions across directories without turning the root `quest.toml` into a merge-conflict magnet. Validate duplicate task names, path traversal outside the repository root, nested includes (reject cycles and keep includes flat or bounded), and include-file invalidation per task (editing one included file selects only that file's tasks and dependents, not the whole repo). Migrate **every** manifest reader (`packages/core/src/manifest.ts` `autoMergeOptOut`, `packages/cli/src/ci/test.ts`, `packages/cli/src/pr/base-merge.ts`, `packages/land/src/land.ts`, `packages/land/src/land-generated.ts`, `packages/land/src/land-watch-landing.ts`, `packages/land/src/land-watch-red.ts`) onto the shared multi-file loader so included manifests work identically everywhere.
- **Cross-host artifact handoff (`outputs`):** allow a task or setup step to declare repository-relative `outputs` (files or directories) that downstream `after` tasks on a *different* `(os, arch)` consume (e.g., cross-compiling `armv7` test binaries on a fast `linux/aarch64` worker and executing them natively on an AArch32-capable `linux/armv7` worker, or building mobile test bundles on `macos/aarch64` for a USB test device). Relax `checkAfter`'s same-OS requirement strictly when the producer declares `outputs` (rejecting cross-platform `after` edges that declare no `outputs`).
- **Pure static platform planning (`quest test --query`):** extend `quest test --query` JSON output (`quest schema test --query`) with `arch`, `platform`, `primary`, and `outputs` while keeping `--query` strictly pure and zero-execution (no Nix evaluation, no `shellHook`, no `cargo metadata`) so a credentialed scheduler can safely filter unaffected platforms from git diff + `quest.toml` alone without running candidate code. Target-platform task-cache digest calculation and lookup remain strictly inside `quest test` on the matching target worker.

Non-goals: implementing `quest run`, `[tasks.*]`, or `[recipes]` (owned by [quest-run-and-language-recipes.md](/quest/m0/ci/quest-run-and-language-recipes.md)), implementing the fleet scheduler or remote worker daemon (owned by [fleet-ci-scheduler-and-workers.md](/quest/m0/ci/fleet-ci-scheduler-and-workers.md)), or integrating `mise` toolchains (owned by [mise-windows-toolchain-cache.md](/quest/m0/ci/mise-windows-toolchain-cache.md)).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` of hardware-native fleet CI and `just` replacement):

- ✅ Default `[repo] primary` to `linux/aarch64` with explicit `arch` / `platforms` targeting across `linux/aarch64`, `linux/x86_64`, `linux/armv7`, `macos/aarch64`, and `windows/x86_64`, so portable `main` gates run on ARM64 Linux while secondary platforms run only when scoped tasks match their platform (rejected: keeping `os`-only manifests; defaulting primary to `linux/x86_64`; gating every `main` merge on all five platforms).
- ✅ Support cross-host task artifact handoff (`outputs` → `after` across platforms) in the manifest contract to enable zero-emulation cross-compile + native execution on small or device-attached hardware (rejected: restricting every task chain to a single host).
- ✅ Support composable `include = [...]` sub-manifests in `quest.toml` so large monorepos do not recreate `justfile`'s merge-conflict hotspot (rejected: requiring every task in one root `quest.toml`).

Implementation guidance:

1. **Manifest schema & multi-file loader (`packages/core/src/manifest.ts`, `packages/protocol/`):**
   - Define `TASK_ARCHES = ["aarch64", "x86_64", "armv7"]` and valid `(os, arch)` platform pairs (`linux/{aarch64,x86_64,armv7}`, `macos/aarch64`, `windows/{x86_64,aarch64}`). Normalize `os`/`arch` and `platforms` onto each `ManifestTask` as resolved `platforms: Platform[]` (defaulting to `[repo] platforms` when unset, or every platform matching `nix`'s default OS set, excluding `linux/armv7` unless explicitly opted into so ordinary Linux tasks do not silently require AArch32).
   - Add `[repo] primary` (default `"linux/aarch64"` when unset) and `[repo] include` (list of repo-relative TOML file paths, disallowing `..` or symlinks). Expose a pure multi-file loader `loadQuestManifest(readFile)` (where `readFile` reads from a working tree or git commit tree) alongside `parseQuestManifest(text)`, tracking each task's defining file (`sourceFile`) so editing an included manifest invalidates only tasks declared in that file and their `after` consumers.
   - Migrate every existing root-only `parseQuestManifest` caller onto `loadQuestManifest(readFile)` (or a git-tree helper backed by `git show <commit>:<path>`):
     - `packages/core/src/manifest.ts` (`autoMergeOptOut`, accepting a loader or read callback)
     - `packages/cli/src/ci/test.ts` (working-tree and base-commit manifest reads)
     - `packages/cli/src/pr/base-merge.ts` (`declaredGenerated` via git blob reads)
     - `packages/land/src/land.ts`, `packages/land/src/land-generated.ts`, `packages/land/src/land-watch-landing.ts`, `packages/land/src/land-watch-red.ts`
   - Add `outputs: string[]` on tasks/setup steps (relative paths/globs with `patternError` validation, disallowing `..` and absolute paths). Update `checkAfter` so cross-platform `after` edges are valid if and only if the producer declares non-empty `outputs`; keep same-platform `after` behavior unchanged. Keep automatic `cache = false` default for any task with consumers unless deterministic artifact caching is added later.
2. **Host platform matching & static `--query` (`packages/cli/src/ci/test.ts`, `packages/cli/src/commands/ci.ts`):**
   - Detect host capabilities: `nativeArch()` maps `arm64 -> aarch64`, `x64 -> x86_64` (keeping `nixSystem()` strictly `aarch64-linux` / `x86_64-linux` / `aarch64-darwin`), and on `linux/aarch64` optionally probes `setarch linux32 true` (or accepts `--platform linux/armv7`) so an AArch32-capable `aarch64-linux` host executes `linux/armv7` tasks natively using the 64-bit `quest` binary and `aarch64-linux` Nix store.
   - Extend `--query` with repeatable `--arch <arch>` / `--platform <os/arch>` flags, outputting `arch`, `platform`, `primary`, and `outputs` without executing Nix, `shellHook`, or `cargo metadata`.
   - Update `quest schema test --query` and `docs/ci.md` to document `arch`, `platforms`, `primary`, `include`, and `outputs`.
3. **Tests (`packages/core/test/`, `packages/cli/test/`, `packages/land/test/`):**
   - Unit tests for platform normalization, invalid `(os, arch)` rejection, `include` merging, duplicate task/cycle rejection, per-file invalidation diffing, cross-platform `after` with and without `outputs`, and proving `autoMergeOptOut`, `base-merge`, `land-generated`, and `land-watch-red` all handle included sub-manifests with cross-file `after` links cleanly.

## Related

- [Replace just with quest run and built-in language recipes](/quest/m0/ci/quest-run-and-language-recipes.md) - builds `[tasks.*]` and `[recipes]` on this manifest schema
- [Ship central fleet CI scheduler and pull-based workers](/quest/m0/ci/fleet-ci-scheduler-and-workers.md) - consumes static `--query` platform plans and `outputs` for multi-host dispatch
- [Spike direct fleet CI execution](/quest/m0/ci/spike-fleet-ci-execution.md) - prototypes cross-host `linux/aarch64 -> linux/armv7` handoff on an AArch32-capable 64-bit worker
