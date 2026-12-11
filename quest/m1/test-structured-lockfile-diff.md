# [M] Narrow Cargo.lock and bun.lock workspace selection via structured lockfile diffing

## Goal

Diff `Cargo.lock` and `bun.lock` structurally inside `quest test`'s workspace unit selection (`unitSelected()`) so a lockfile update selects only the Cargo crates or JS packages whose resolved dependency closure actually changed, instead of invalidating every member of the workspace, while falling back to all workspace units whenever parsing, base comparison, or resolver metadata is uncertain.

Non-goals: building a standalone `quest impact` CLI, suppressing checks via AST/tree-sitter analysis (unsound under macros, `#[cfg]`, `build.rs`, and doctests; the [coverage-indexed TIA spike](/docs/spikes/tia.md) found that even sound per-test selection saves under 1% of moq's test CPU), handling `flake.lock` (already isolated by [Export per-language dev shells from mkFlake and add optional dev_shell key to quest.toml](/quest/m0/ci/per-task-shells.md)), or changing Cargo's complete-batch cache key (`#1769`).

## Plan

Decided 2026-12-10 (maintainer, `/quest-import` of [#1784](https://github.com/kixel-ai/quest/issues/1784)):

- ✅ Narrow `#1784` to structured `Cargo.lock` and `bun.lock` diffing inside `quest test`'s `unitSelected()`, dropping `flake.lock`, standalone `quest impact`, and AST check suppression (rejected: closing without lockfile narrowing; building full AST-based `quest impact`).

Implementation design (`packages/cli/src/task-cache.ts`, `packages/cli/src/js-workspace.ts`, `packages/cli/src/test.ts`):

1. **Structured `Cargo.lock` diff (`task-cache.ts`, `test.ts`):**
   - When `Cargo.lock` changed since `base` (and root `Cargo.toml` workspace `[workspace.dependencies]`/`[patch]`/`[profile]` did not force whole-workspace selection), parse base and head `Cargo.lock` (`smol-toml`), identify every `(name, version, source, checksum)` package entry added, removed, or modified, and intersect those package IDs with each workspace member's resolved dependency closure from `cargo metadata --locked` (selecting only affected crates and their workspace dependents, while preserving `#1769`'s complete-batch cache key over the selected set).
   - Fall back conservatively to selecting all Cargo workspace members on missing base lockfile, parse error, or unrecognized lockfile format version.
2. **Structured `bun.lock` diff (`js-workspace.ts`, `test.ts`):**
   - Compare base and head `bun.lock` resolved package entries (`packages` map / `workspaces` specifiers), identify changed package resolutions, and map them onto only the JS workspace packages whose resolved dependency closure references a changed entry (plus their local workspace dependents).
   - Fall back conservatively to all JS workspace packages on root `overrides`/`patchedDependencies`/format changes or parse uncertainty.
3. **Verification:**
   - Unit tests covering single-leaf dependency bumps in `Cargo.lock` and `bun.lock` (selecting only affected members + transitive dependents), shared dependency bumps, lockfile deletions/malformed base fallback to all units, and Cargo complete-batch key invariance.

## Closes

- [#1784](https://github.com/kixel-ai/quest/issues/1784)
