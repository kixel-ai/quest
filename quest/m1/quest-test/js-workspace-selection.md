# [M] Diff-scoped JS/TS workspace selection and batched miss execution

## Goal

Add `workspace = "js"` to `quest test`: discover packages and internal dependency edges from root `package.json` workspaces, compute per-package resolved closures from `bun.lock` plus cross-tree relative file reads, filter to diff-affected packages, execute all cache-missed packages in one batched invocation, cache passes per package (with strict-completeness partial-failure JUnit caching where declared), and adopt it in this repository's `quest.toml`.

## Plan

Decided 2026-12-04 (maintainer, `/quest-plan`):

- ✅ Implement the `"js"` half of `workspace = "cargo" | "js"` (with optional `exclude_units`), batching cache-missed packages into one invocation via `QUEST_UNITS` and ready-to-pass Bun filter flags (such as `QUEST_BUN_FILTERS` carrying `--filter=<pkg>`), and caching each package under its own individual digest locally and remotely (rejected: hand-maintained per-package `paths` in every repo; per-folder nested `quest.toml` caching; keeping JS workspace caching local-only).
- ✅ Reuse the strict-completeness partial-failure JUnit caching bar from [Diff-scoped Cargo workspace selection and batched miss execution](/quest/m1/quest-test/cargo-batch-selection.md) when a JS workspace test declares `junit`.

Implementation notes:

- Read root `package.json`'s `workspaces` entries (supporting literal paths and workspace globs), resolve each member's `package.json`, build the internal dependency graph across `dependencies`, `devDependencies`, `peerDependencies`, and `optionalDependencies`, and resolve each package's transitive external dependency versions from `bun.lock` so bumping an external dependency in one package does not invalidate unrelated packages.
- Scan workspace JS/TS sources for relative cross-tree file reads (`../` paths escaping the package directory, following `moq/sh/js/workspace.py`'s model) and combine them with explicit `inputs` in `quest.toml` so shared fixtures (such as cross-language JSON vectors) stay sound automatically. Treat package-local `bench/` edits as selecting only the owning package.
- Migrate this repository's `quest.toml` onto `workspace = "js"` where applicable (eliminating hand-maintained cross-package file lists such as individual `packages/server/src/*` entries), and verify Vitest 5.1's `fsModuleCache` and `experimental.recordDependencies` for fast local inner-loop runs where compatible with deterministic caching.

Tests: unit and integration tests for workspace discovery, reverse-dep diff selection, per-package `bun.lock` closure isolation, cross-tree relative fixture tracking, batched miss execution with `QUEST_UNITS`/`QUEST_BUN_FILTERS`, scoped `@org/pkg` cache keys, and strict-completeness partial-failure JUnit caching.

## Required

- [Diff-scoped Cargo workspace selection and batched miss execution](/quest/m1/quest-test/cargo-batch-selection.md) - establishes the `workspace = "..."` batch runner and strict JUnit partial-failure caching
- [Support scoped JS package names on the task-cache wire and Worker](/quest/m1/quest-test/unit-wire-scoped-names.md) - enables remote caching for scoped npm package names

## Related

- [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md) - shares per-package JS passes across hosts
