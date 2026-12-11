# [S] Eliminate per-package JS workspace discovery and input-digest overhead in quest test

## Goal

Profile and cut warm all-hit `workspace = "js"` overhead in `quest test` on large multi-package workspaces (such as `moq-dev/moq`'s 34-package JS workspace, reported at ~8 s CPU/wall per task across 29 hits on `fbfb769`) to well under 1 s per invocation across multiple JS tasks, preserving exact cache keys and dirty-working-tree correctness.

Non-goals: adding cross-run Git-ID persistent memoization before invocation-local reuse and pre-indexing are measured (a clean Git blob ID alone does not prove working-tree bytes or resolved import targets are unchanged), or weakening bench exclusions or relative-import scanning from `#1454`.

## Plan

Post-[#1799](https://github.com/kixel-ai/quest/pull/1799) (which already fixed `parseBunLock`, `treeFiles`, `cargoConfigs`, and glob regex compilation), three verified invocation-local hotspots remain in `packages/cli/src/js-workspace.ts` and `packages/cli/src/task-cache.ts`:

1. **Measure first:**
   - Build a rerunnable benchmark (extending `scripts/bench/test-bench.sh` or a dedicated fixture) over a ~30-package JS workspace running two `workspace = "js"` tasks (`check` + `test`) with 100% cache hits, isolating discovery (`jsWorkspace`), `bun.lock` closure (`external()`), relative-literal source scanning (`scan()`), per-unit `inputFiles()` + digesting, and disk-cache replay (CPU and wall time).
2. **Eliminate repeated work within one `quest test` invocation:**
   - **`packages/cli/src/js-workspace.ts` (`external()`):** compute the hoisted root `package.json` lock closure once instead of re-traversing it from scratch for every workspace package, and memoize per-package `RUNTIME` lock closures within `jsWorkspace()`.
   - **`packages/cli/src/js-workspace.ts` (`scan()`):** memoize file reads and parsed relative-import literals per file within `jsWorkspace()` so cross-package imports never re-read or re-scan the same file, and replace linear `owner(path)` scans over `members` with directory/prefix lookup.
   - **`packages/cli/src/task-cache.ts` (`inputFiles()` / `reads()`):** pre-index `tree.files` by owning workspace directory and pre-evaluate task-wide `invalidateAll`, `task.inputs`, `task.exclude`, and `task.paths` once per task (sharing directory ownership across tasks in one run) instead of scanning all repo files against all workspace directories and patterns for every unit (`O(units * files * dirs)`).
   - Preserve exact package-specific resolution, `bench/` exclusions, and `unit_inputs` semantics from [test-explicit-units.md](/quest/m0/ci/test-explicit-units.md).
3. **Verification:**
   - Record before/after CPU and wall time on the ~30-package fixture in the PR.
   - Add tests verifying identical digest keys before and after optimization, plus accurate invalidation on identical inputs, single-file edits, dirty/untracked files, newly added imports, and `bun.lock` changes.

## Required

- [Accept explicit workspace units and per-unit inputs in quest test](/quest/m0/ci/test-explicit-units.md) - settles JS per-unit input semantics before optimizing workspace discovery and input indexing

## Closes

- [#1817](https://github.com/kixel-ai/quest/issues/1817)
