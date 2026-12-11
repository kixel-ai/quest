# [L] Roll out coverage-indexed Test Impact Analysis in quest test

## Goal

Integrate coverage-indexed Test Impact Analysis (`quest tia`) into `quest test` for both local dev (`just test` / `just gate`) and the `main` merge queue (`gate` tier), using the storage contract, `base_sha`-anchored diff coordinates, and conservative fallback rules measured by the [TIA spike](/docs/spikes/tia.md), while keeping full affected-crate/package suites on `stable` (`release-gate`) and 6h nightlies.

Non-goals: skipping compilation or typechecking of affected dependents, reusing `TaskResult`'s `junit.xml`/`metrics.json`-only pass wire for coverage indices, using TIA on `stable` / `release-gate` / `nightly`, or starting implementation before the spike clears >80% test CPU savings and >99% point-estimate defect recall.

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit + PR #1790 tiebreaker trim):

- ✅ Target both local dev (`just test` / `just gate`) and the `main` merge queue (`gate` tier) once the spike clears >80% savings and >99% point-estimate recall, keeping full affected-crate coverage on `stable` and 6h `main -> stable` nightlies; keep detailed storage/wire/fallback design deferred until the spike writes its measured findings here (rejected: local-only TIA with no merge-queue speedup; pre-specifying speculative wire details before the spike measures index sizes and fallback rates).

Spike results (2026-12-11, `moq-dev/moq` at `a23ea8cc17`, details in the [TIA spike](/docs/spikes/tia.md)): the bar is **not** met.

- **Savings: 0.9%.** Over 236 Rust-touching PRs in the following 7 days, a sound function-level index saves 0.9% of test CPU against moq's existing `sh/rs/select.sh` affected-crate selection (224 PRs save nothing). The cause is the fallback: 217 PRs change a Rust line outside every indexed function (fields, variants, attributes, `use`, `mod`, type and impl headers, `const`), 84 add a Rust file, and 43 change `Cargo.lock` or another workspace-wide trigger. Unsound bounds: file-level fallback saves 18.9%, and this prototype with no fallback at all saves 80.6%.
- **Recall: 100%.** 306 of 306 `cargo-mutants` defects (from 770 sampled) are caught under the sound selector, with a 95% upper bound of 0.97% on the miss rate. Without the crate fallback, 2 `const` mutants are missed (99.35%). No real historical PR test failures exist to replay, because moq runs no PR CI.
- **Index cost:** about 3,400 CPU-s per base, roughly 6× one plain full-suite run. The index is 59 MB of JSON and 1.24 MB with zstd -19, small enough for a nightly artifact or a `packages/cache` blob.
- **Coordinates:** diffing `base_sha..HEAD` as specified selects the whole workspace for 229 of 236 PRs once drift includes a `Cargo.toml` change, costing 80% more than the baseline. Any rollout must map the PR's own diff back to base lines.
- **Mandatory fallbacks:** workspace-wide triggers, any Rust line outside an indexed function (including `const`/`static` initializers, which leave no coverage), new files, build scripts, and proc-macro crates.

## Waiting

- Maintainer: The TIA spike measured 0.9% sound test-CPU savings over moq's `select.sh` across 236 PRs, against the >80% bar, with 100% recall on 306 mutants (95% miss bound 0.97%). Per the plan, results below the bar are escalated here. What happens to this rollout and the `tia` epic?
  - Drop the rollout and the `tia` epic (Recommended) - sound selection saves about 1% because 92% of moq PRs edit definitions coverage cannot attribute, and even the unsound no-fallback ceiling is 80.6%
  - Narrow to local-only rollout - selection is identical, so local runs would save the same ~1% for the index's ~3,400 CPU-s nightly cost
  - Re-spike with a symbol-reference index (rust-analyzer or SCIP) - could attribute field, type, and `const` edits to referencing functions, but it would have to beat this prototype's 80.6% no-fallback result while staying sound, which needs compiler-level tooling
