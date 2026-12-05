# [M] Diff-scoped JS/TS workspace selection and batched miss execution

## Goal

Add `workspace = "js"` to `quest test`: discover packages and internal dependency edges from root `package.json` workspaces, compute per-package resolved closures from `bun.lock` plus transitive cross-tree source/fixture reads, filter to diff-affected packages (bypassing diff filtering on `--all`, `--only`, or workspace-wide triggers), execute all cache-missed packages in one batched invocation, cache passes per package (with strict-completeness local/protected-OIDC partial-failure JUnit caching where declared), and adopt it for member-package tests in this repository's `quest.toml`.

## Plan

Decided 2026-12-04 (maintainer, `/quest-plan`):

- ✅ Implement the `"js"` half of `workspace = "cargo" | "js"` (with optional `exclude_units`), batching cache-missed packages into one invocation via `QUEST_UNITS` and ready-to-pass Bun filter flags (such as `QUEST_BUN_FILTERS` carrying `--filter=<pkg>`), and caching each package under its own individual digest locally and remotely (rejected: hand-maintained per-package `paths` in every repo; per-folder nested `quest.toml` caching; keeping JS workspace caching local-only).
- ✅ Reuse the strict-completeness partial-failure JUnit caching rule and merge-queue exit-0 upload boundary from [Diff-scoped Cargo workspace selection and batched miss execution](/quest/m1/quest-test/cargo-batch-selection.md) when a JS workspace test declares `junit` (never uploading report-derived partial passes from merge-queue candidate runs).

Implementation notes:

- Read root `package.json`'s `workspaces` entries (supporting literal paths and workspace globs), resolve each member's `package.json`, build the internal dependency graph across `dependencies`, `devDependencies`, `peerDependencies`, and `optionalDependencies`, and resolve each package's transitive external dependency versions from `bun.lock` so bumping an external dependency in one package does not invalidate unrelated workspace packages.
- Scan workspace JS/TS sources for relative cross-tree file reads (`../` paths escaping the package directory, following `moq/sh/js/workspace.py`'s model), **following imported JS/TS source files transitively** (so a package importing another package's un-declared source file, like `packages/cli` importing `packages/server/src/sync-tree.ts` -> `./webhook.ts`, covers the full transitive import graph rather than only the first hop), and combine them with explicit `inputs` in `quest.toml`. Treat package-local `bench/` edits as selecting only the owning package.
- Document that `workspace = "js"` commands (including wrapper scripts that read `QUEST_UNITS` or `QUEST_BUN_FILTERS` internally) must honor the supplied selection without statically requiring literal variable names in `run`, and bypass unit-level diff filtering on `--all`, `--only`, or workspace-wide triggers while still honoring `exclude_units`.
- Apply existing report validation before caching passes from exit-0 batches, and use `unitNameSegment` to encode scoped package names (such as `@kixel-ai/quest-core`) as one report directory segment.
- Update `packages/core/src/core/host-metrics.ts` (`gate` and `unit` `crate` positions) to accept scoped npm package names up to 200 characters (reusing `isPackageUnitName` while preserving legacy dotted identifiers and keeping `NAME` for `task`), and preserve composite `task:crate` unit keys across sender, parser, and storage.
- Migrate member-package tests in this repository's `quest.toml` (`packages/core`, `packages/cache`, `packages/server`, `packages/web`) onto `workspace = "js"` where applicable, while keeping root-level tests that run outside `workspaces: ["packages/*"]` (such as root `test`, `tsc`, `lifecycle-js`, and `lifecycle-bin`) as explicit-`paths` tests with root `package.json`/`bun.lock` inputs. Enable Vitest 5.1 `fsModuleCache` and `experimental.recordDependencies` for fast local inner-loop runs where compatible with deterministic cache keys.

Tests: unit and integration tests for workspace discovery, reverse-dep diff selection (`--all`, `--only` on clean checkout, `exclude_units`), per-package `bun.lock` closure isolation, transitive cross-tree relative import and fixture tracking, batched miss execution with `QUEST_UNITS`/`QUEST_BUN_FILTERS`, scoped `@org/pkg` cache keys, host-metrics uploads (including >64-char scoped names and legacy dotted IDs), and report directories, exit-0 report validation, and strict-completeness partial-failure JUnit caching (local-only / no merge-queue partial upload).

## Waiting

- Maintainer: How should `workspace = "js"` discovery handle legacy npm package names with uppercase letters (such as `@Kixel/Tools`)?
  - Reject at discovery (Recommended) - fail loudly with an error naming the workspace member, matching npm's rule for new packages and avoiding case-folding collisions in `unitNameSegment`
  - Accept and encode - allow uppercase npm names and update `isPackageUnitName` and `unitNameSegment` to preserve them without collisions

## Required

- [Diff-scoped Cargo workspace selection and batched miss execution](/quest/m1/quest-test/cargo-batch-selection.md) - establishes the `workspace = "..."` batch runner and strict JUnit partial-failure caching

## Closes

- [#1418](https://github.com/kixel-ai/quest/issues/1418)

## Related

- [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md) - shares per-package JS passes across hosts
