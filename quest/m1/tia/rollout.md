# [L] Roll out coverage-indexed Test Impact Analysis in quest test

## Goal

Integrate coverage-indexed Test Impact Analysis (`quest tia`) into `quest test` so nightly runs publish compact `file:line -> [test_ids]` inverted indices to a dedicated coverage-index storage endpoint on `packages/cache`, and local dev (`just test` / `just gate`) plus the `main` merge queue (`gate` tier) diff `index.base_sha..HEAD` against the latest base index to pass exact test filters to `cargo-nextest` and `bun test`, falling back cleanly to full affected-crate/package suites whenever coverage is stale, missing, or structural files change, while `stable` (`release-gate`) and 6h nightlies always run full suites.

Non-goals: skipping compilation or typechecking of affected dependents, reusing `TaskResult`'s `junit.xml`/`metrics.json`-only pass wire for coverage indices, using TIA on `stable` / `release-gate` / `nightly`, or shipping this before [Spike coverage-indexed Test Impact Analysis on historical moq PRs](/quest/m1/tia/spike.md) clears its >80% CPU cut and >99% recall bar.

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit + PR #1790 review fixes):

- ✅ Target both local dev (`just test` / `just gate`) and the `main` merge queue (`gate` tier) once the spike clears >80% savings and >99% recall, with full affected-crate coverage preserved on `stable` and 6h `main -> stable` nightlies (rejected: local-only TIA with no merge-queue speedup).

Implementation design (refined by the spike's findings):

1. **Dedicated coverage-index schema & storage (`packages/core/src/core/tia.ts`, `packages/cache/src/tia.ts`, `packages/cli/src/tia.ts`):**
   - Define a compact, versioned, compressed inverted index (`base_sha`, `runner`, `file -> sorted line-range -> test_id[]` with string-interned test names).
   - Add a dedicated expand-first `packages/cache` Worker route (e.g., `PUT/GET /tia/<visibility>/<owner>/<repo>/<runner>/<base_sha>` backed by the existing public/private B2 buckets with OIDC writes from protected `main` nightlies and read-only org/anonymous lookups, separate from `TaskResult`'s 16 MiB `junit.xml`/`metrics.json` pass allowlist), or publish/fetch as a nightly CI artifact if the spike shows index sizes/access patterns favor artifacts.
   - Add `quest tia index` (collect/emit index from `llvm-cov` profraw or Bun coverage output) and `quest tia select` (compute affected test filter or emit explicit fallback reason).
2. **Coordinate-safe diff base & conservative fallbacks:**
   - Compute the selection diff strictly from the fetched index's **`base_sha` to `HEAD`** (not `merge-base..HEAD`) so hunk line numbers match the index's exact line coordinates and any tests added on `main` after `base_sha` automatically appear as added files and are included.
   - Fall back to the full affected crate/package whenever: no index exists within the freshness window (or `base_sha` is not an ancestor of `HEAD`), the diff touches `Cargo.toml`/`Cargo.lock`/`package.json`/`bun.lock`/build scripts/proc-macros/fixtures/config files, any changed hunk hits uncovered lines, or the filter exceeds a threshold (e.g. >50% of tests in the crate).
   - Always include any test file or `#[test]`/`test()` function added or modified in `base_sha..HEAD`.
3. **`quest test` integration (`quest.toml`, `packages/cli/src/test.ts`):**
   - Support opt-in `tia = "nextest" | "bun"` on `[tests.<name>]` in `quest.toml` (active on `gate` tier unless `--no-tia` or `--all` is passed; always off on `nightly`/`release-gate`/`weekly`).
   - Include the exact selected filter (or `"full"`) in task-cache digests so a TIA-filtered pass never satisfies a full-suite cache lookup, while repeated TIA runs on unchanged diffs still cache-hit.
   - Record TIA selection rate, fallback reasons, and estimated test CPU saved in telemetry so escapes caught on nightly can be attributed back to TIA immediately.
4. **Verification:**
   - Unit and integration tests covering `base_sha..HEAD` coordinate alignment (explicitly testing lines inserted on `main` after `base_sha` and newly added `main` tests), every mandatory fallback condition, distinct cache keys between TIA-filtered and full passes, Worker upload/download isolation, and end-to-end execution with `bun test` and `cargo nextest` filters.

## Required

- [Spike coverage-indexed Test Impact Analysis on historical moq PRs](/quest/m1/tia/spike.md) - must confirm >80% CPU savings and >99% defect recall before implementing rollout

## Related

- [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md) - shares the OIDC write / org-token read auth model in `packages/cache`
