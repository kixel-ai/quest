# [M] Spike coverage-indexed Test Impact Analysis on historical moq PRs

## Goal

Empirically measure whether per-test coverage indexing (`llvm-cov` for Rust, Bun coverage for JS/TS) can cut test CPU by >80% while achieving >99% point-estimate defect recall before designing or building `quest tia` into `quest test`: build a prototype diff-to-test inverted index and evaluate it across historical `moq-dev/moq` PRs plus ≥300 mutation-generated / real defects, publishing measured CPU savings, point-estimate recall and 95% miss-rate confidence bound, false-negative failure modes, and index size/build cost.

Non-goals: shipping production `quest tia` commands, modifying `moq-dev/moq`'s CI workflows, or lowering the >80% savings / >99% point-estimate recall rollout bar without maintainer review.

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit + PR #1790 review fixes):

- ✅ Prove both >80% test CPU savings and >99% point-estimate defect recall across ≥300 defects (`cargo-mutants` + real historical PR failures, reporting both point estimate and 95% miss-rate upper bound) before finalizing and implementing [Roll out coverage-indexed Test Impact Analysis in quest test](/quest/m1/tia/rollout.md) (rejected: building `quest tia` without an empirical replay; restricting the target to local dev upfront; inconsistent 60% vs 80% escalation thresholds).

Spike procedure (in a throwaway worktree, writing measured results and refined storage/fallback rules into [Roll out coverage-indexed Test Impact Analysis in quest test](/quest/m1/tia/rollout.md)):

1. **Build a prototype inverted index:**
   - Run per-test coverage collection (`llvm-cov` / `cargo-llvm-cov` or per-binary profraw mapping via `cargo-nextest`) on a pinned `moq-dev/moq` base commit (and optionally `kixel-ai/quest` for Bun/TS coverage) to emit a compact `file:line-range -> [test_ids]` inverted index tied to `base_sha`.
   - Measure index generation wall/CPU cost and compressed artifact size (to decide between a dedicated `packages/cache` endpoint vs nightly CI artifacts for storage).
2. **Measure CPU savings and defect recall:**
   - **CPU savings:** replay ≥50 historical `moq-dev/moq` PRs after `base_sha`, computing diffs from the index's `base_sha` to `HEAD` (so line coordinates match the index and tests added since `base_sha` are included as added files), plus mandatory fallbacks for `Cargo.toml`/`Cargo.lock`/`package.json`/`bun.lock`, build scripts, proc-macros, and uncovered lines. Measure test CPU and wall reduction vs full affected-crate `cargo nextest`, plus staleness decay over 1–7 days of `main` commits.
   - **Defect recall (≥300 defects):** combine all available real historical PR test failures with ≥300 `cargo-mutants`-generated single-hunk defects caught by the full test suite; report point-estimate recall (`<=2` misses in 300 clears `>99%`), 95% confidence upper bound on miss rate, and root cause of every miss.
3. **Unified go/no-go handoff:**
   - If the spike clears **>80% test CPU savings** AND **>99% point-estimate defect recall**, populate the measured storage, coordinate-diff, and fallback plan in [Roll out coverage-indexed Test Impact Analysis in quest test](/quest/m1/tia/rollout.md).
   - Escalate to a maintainer decision (narrow to local-only or drop rollout) on **any** result at or below **80% test CPU savings** or **99% point-estimate defect recall**.
