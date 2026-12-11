# [M] Spike coverage-indexed Test Impact Analysis on historical moq PRs

## Goal

Empirically measure whether per-test coverage indexing (`llvm-cov` for Rust, Bun coverage for JS/TS) can cut test CPU by >80% while achieving >99% defect recall before building `quest tia` into `quest test`: build a prototype diff-to-test inverted index and evaluate it across historical `moq-dev/moq` PRs plus ≥300 mutation-generated / per-test defects so the >99% recall bar is statistically meaningful, publishing measured CPU savings, recall, false-negative failure modes, and index size/build cost.

Non-goals: shipping production `quest tia` commands, modifying `moq-dev/moq`'s CI workflows, or lowering the >80% savings / >99% recall rollout bar without maintainer review.

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit + PR #1790 review fixes):

- ✅ Prove both >80% test CPU savings and >99% defect recall with a statistically valid defect sample (≥300 defects via `cargo-mutants` + real historical PR failures, not 20 PRs alone) before committing to production rollout (rejected: building `quest tia` without an empirical replay; restricting the target to local dev upfront; inconsistent 60% vs 80% escalation thresholds).

Spike procedure (in a throwaway worktree, recording results in [Roll out coverage-indexed Test Impact Analysis in quest test](/quest/m1/tia/rollout.md)):

1. **Build a prototype inverted index:**
   - Run per-test coverage collection (`llvm-cov` / `cargo-llvm-cov` or per-binary profraw mapping via `cargo-nextest`) on a pinned `moq-dev/moq` base commit (and optionally `kixel-ai/quest` for Bun/TS coverage) to emit a compact `file:line-range -> [test_ids]` inverted index tied to `base_sha`.
   - Measure index generation wall/CPU cost and compressed artifact size.
2. **Measure CPU savings and statistically valid recall:**
   - **CPU savings:** replay ≥50 historical `moq-dev/moq` PRs after `base_sha`, computing diffs from the index's `base_sha` to `HEAD` (so line coordinates match the index and tests added since `base_sha` are included as added files), plus mandatory fallbacks for `Cargo.toml`/`Cargo.lock`/`package.json`/`bun.lock`, build scripts, proc-macros, and uncovered lines. Measure test CPU and wall reduction vs full affected-crate `cargo nextest`, plus staleness decay over 1–7 days of `main` commits.
   - **Defect recall (≥300 defects):** combine all available real historical PR test failures with ≥300 `cargo-mutants`-generated single-hunk defects caught by the full test suite (measuring both per-defect and per-failing-test recall, along with exact root causes for every missed defect and a 95% confidence bound on miss rate).
3. **Unified go/no-go handoff:**
   - Document measured results, confidence bounds, and exact fallback rules in [Roll out coverage-indexed Test Impact Analysis in quest test](/quest/m1/tia/rollout.md).
   - Escalate to a maintainer decision (narrow to local-only or drop rollout) on **any** result that misses the epic bar (**<=80% test CPU savings** or **<=99% defect recall**).
