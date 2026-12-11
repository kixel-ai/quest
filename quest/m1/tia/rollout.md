# [L] Roll out coverage-indexed Test Impact Analysis in quest test

## Goal

Integrate coverage-indexed Test Impact Analysis (`quest tia`) into `quest test` so nightly runs publish compact `file:line -> [test_ids]` inverted indices into the shared task/artifact cache, and local dev (`just check`) plus the `main` merge queue (`gate` tier) intersect `git diff` hunks with the latest base index to pass exact test filters to `cargo-nextest` and `bun test`, falling back cleanly to full affected-crate/package suites whenever coverage is stale, missing, or structural files change, while `stable` (`release-gate`) and 6h nightlies always run full suites.

Non-goals: skipping compilation or typechecking of affected dependents, using TIA on `stable` / `release-gate` / `nightly`, or shipping this before [Spike coverage-indexed Test Impact Analysis on historical moq PRs](/quest/m1/tia/spike.md) meets its >80% CPU cut and >99% recall bar.

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit):

- ✅ Target both local dev and the `main` merge queue (`gate` tier) once the spike clears >99% recall, with full affected-crate coverage preserved on `stable` and 6h `main -> stable` nightlies (rejected: local-only TIA with no merge-queue speedup).

Implementation design (refined by the spike's findings):

1. **Index format & publishing (`packages/core/src/core/tia.ts`, `packages/cli/src/tia.ts`):**
   - Define a compact, versioned binary/JSON inverted index (`base_sha`, `runner`, `file -> sorted line-range -> test_id[]` with string-interned test names) published by nightly runs alongside existing remote cache artifacts.
   - Add `quest tia index` (collect/emit index from `llvm-cov` profraw or Bun coverage output) and `quest tia select --base <ref>` (compute affected test filter or emit explicit fallback reason).
2. **Conservative fallback invariants:**
   - Fall back to the full affected crate/package whenever: no index exists within the freshness window, a diff touches `Cargo.toml`/`Cargo.lock`/`package.json`/`bun.lock`/build scripts/proc-macros/fixtures/config files, a changed hunk hits uncovered lines, or the filter exceeds a threshold (e.g. >50% of tests in the crate).
   - Always include any test file or `#[test]`/`test()` function added or modified by the diff itself.
3. **`quest test` integration (`quest.toml`, `packages/cli/src/test.ts`):**
   - Support opt-in `tia = "nextest" | "bun"` on `[tests.<name>]` in `quest.toml` (active on `gate` tier unless `--no-tia` or `--all` is passed; always off on `nightly`/`release-gate`/`weekly`).
   - Include the exact selected filter (or `"full"`) in task-cache digests so a TIA-filtered pass never satisfies a full-suite cache lookup, while repeated TIA runs on unchanged diffs still cache-hit.
   - Record TIA selection rate, fallback reasons, and estimated test CPU saved in telemetry so escapes caught on nightly can be attributed back to TIA immediately.
4. **Verification:**
   - Unit and integration tests covering diff-to-test selection, every mandatory fallback condition, distinct cache keys between TIA-filtered and full passes, and end-to-end execution with `bun test` and `cargo nextest` filters.

## Required

- [Spike coverage-indexed Test Impact Analysis on historical moq PRs](/quest/m1/tia/spike.md) - must confirm >80% CPU savings and >99% defect recall before implementing rollout
- [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md) - provides the shared remote cache path and trust model for publishing/fetching base coverage indices
