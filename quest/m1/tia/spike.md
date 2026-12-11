# [M] Spike coverage-indexed Test Impact Analysis on historical moq PRs

## Goal

Empirically measure whether per-test coverage indexing (`llvm-cov` for Rust, Bun coverage for JS/TS) can cut test CPU by >80% while achieving >99% defect recall before building `quest tia` into `quest test`: replay ≥50 historical `moq-dev/moq` PRs (specifically oversampling PRs whose tests caught real failures in CI or locally) against a prototype diff-to-test inverted index and publish the measured CPU savings, recall, false-negative failure modes, and index size/build cost.

Non-goals: shipping production `quest tia` commands, modifying `moq-dev/moq`'s CI workflows, or lowering the recall bar without maintainer review.

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit):

- ✅ Prove the recall and CPU-reduction numbers on real historical PRs (including real test-catching failures) before committing to production rollout (rejected: building `quest tia` without an empirical replay; restricting the target to local dev upfront).

Spike procedure (in a throwaway worktree, recording results in this epic's rollout quest):

1. **Build a prototype inverted index:**
   - Run per-test coverage collection (`llvm-cov` / `cargo-llvm-cov` or per-binary profraw mapping via `cargo-nextest`) on a pinned `moq-dev/moq` base commit (and optionally `kixel-ai/quest` for Bun/TS coverage) to emit a compact `file:line-range -> [test_ids]` inverted index.
   - Measure index generation wall/CPU cost and compressed artifact size.
2. **Replay ≥50 historical PRs:**
   - Select ≥50 merged/failed PRs after the base commit, including at least 20 PRs with real unit/integration test failures from queue or agent history.
   - Compute the selected test set by intersecting `git diff` hunks with the index, plus mandatory fallbacks: always run full crate/file suites when `Cargo.toml`/`Cargo.lock`/`package.json`/`bun.lock`, build scripts, proc-macros, or newly added/uncovered files change, plus newly added/edited tests themselves.
   - Measure: (a) test CPU and wall-time reduction vs full affected-crate `cargo nextest`, (b) defect recall on the failure sample (exact count of missed failures and root cause of every miss), and (c) index staleness decay over 1–7 days of `main` commits.
3. **Go/no-go handoff:**
   - Document measured results and exact fallback rules in [Roll out coverage-indexed Test Impact Analysis in quest test](/quest/m1/tia/rollout.md); if recall <99% or CPU savings <60%, open a maintainer decision to narrow TIA to local-only or drop the rollout quest.
