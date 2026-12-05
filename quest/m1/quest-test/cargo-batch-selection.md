# [M] Diff-scoped Cargo workspace selection and batched miss execution

## Goal

Replace `cargo = true` serial single-crate runs with `workspace = "cargo"` (plus optional `exclude_units`): filter workspace crates against the git diff using `cargo metadata` reverse dependencies, execute all cache-missed crates in one parallel Cargo invocation, validate reports and cache every crate under its own individual digest on exit 0, and cache individually passing crates on partial batch failure locally/on protected OIDC runs when JUnit XML proves complete execution of all expected test targets.

## Plan

Decided 2026-12-04 (maintainer, `/quest-plan`, superseding [Unified Nix-backed CI runner, flake helper, and shared workflows](/quest/m0/ci/README.md)'s 2026-11-27 one-crate-at-a-time execution):

- ✅ Replace `cargo = true` with `workspace = "cargo" | "js"` (implementing `"cargo"` here and `"js"` in [Diff-scoped JS/TS workspace selection and batched miss execution](/quest/m1/quest-test/js-workspace-selection.md)) plus optional `exclude_units` (such as `*-fuzz` crates), batching all cache-missed crates into one parallel Cargo invocation via `QUEST_UNITS` and unambiguous Cargo package ID arguments (such as `QUEST_CARGO_PACKAGES` carrying `-p <pkgid>` so workspace crates sharing a crates.io name never collide) (rejected: keeping `cargo = true` and adding `js = true`; diff filtering without batching).
- ✅ Cache each crate under its own individual digest rather than keying on the exact batch set, so `main` CI (all crates) warms PR subset runs (rejected: keying digests on the exact batch set). This explicitly trades away per-crate feature-declaration isolation during batched test runs (where crate B unifying a dependency feature can hide a missing feature declaration in crate A, or a subset run can test without a feature unified by `--all`); repositories that need subset-invariant feature unification pair `workspace = "cargo"` with `cargo-hakari` (or fixed workspace feature flags), and keep isolated feature checks (such as `no-async`, `media-defaults`, or a nightly per-package `cargo hack` build) as separate non-batched tests.
- ✅ On a failed batch, also cache individually passing crates by parsing JUnit XML strictly when compilation succeeded, no abort/signal/`--fail-fast` cut the batch short, and every expected test target of that crate is accounted for in valid JUnit XML with zero failures or errors (rejected: caching nothing on batch failure; best-effort partial caching without target completeness checks). Report-derived partial-failure passes are kept local (or protected post-landing OIDC runs only) and are never uploaded by the merge queue: merge-queue remote uploads continue to require a directly observed, report-valid exit-0 run per [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md).

Implementation notes:

- Remove `QUEST_CRATE` cleanly (pre-production, no shims) and reject `QUEST_CRATE` references in a `workspace = "cargo"` test's `run` script. Do not statically require `QUEST_UNITS` or `QUEST_CARGO_PACKAGES` to appear literally in `run` so wrapper scripts (such as `bash scripts/test-crates.sh` reading those variables inside the script) stay valid; document that workspace commands must honor the supplied selection and rely on report attribution to validate results when `junit` is declared.
- Extend `cargoWorkspace` in `packages/cli/src/task-cache.ts` to capture external target `src_path` directories (such as examples living outside a crate's folder, as in `moq`'s `test/interop/clients/rust/`) and distinguish crate-local `benches/` edits (selecting only the owning crate, not dependents).
- Filter expanded Cargo units against `changed` (transitive reverse dependencies of directly touched crates), bypassing unit-level diff filtering whenever `--all`, `--only`, or a workspace-wide trigger applies; always apply `exclude_units`.
- Look up every selected crate's digest in the cache up front. If all hit, replay cached reports without invoking Cargo. If one or more miss, run the test command once with all missed crates batched together.
- On exit 0, run the existing report validation (present, well-formed UTF-8/XML, zero terminal test failures, and complete crate attribution) before classifying or caching any pass; split/attribute any declared `junit` report per crate, record each missed crate's pass under its own digest, and copy `--report <dir>/<test>/<crate>/junit.xml`.
- On non-zero exit, apply the strict completeness check for local/protected-OIDC caching only: cache a crate only if the task declared `junit`, the process exited from test failures rather than compilation error (e.g. exit 101) or signal/abort/`--fail-fast`, and every expected testable target of that crate (from `cargo metadata` / nextest's target inventory) appeared in valid JUnit XML with zero failures or errors; otherwise cache nothing for that crate. Never upload report-derived partial passes from merge-queue candidate runs.
- Measure cold-cache and single-crate-edit wall and CPU time on a multi-crate workspace (such as `moq` or a representative multi-crate fixture) to verify cold caches execute one parallel build instead of N serial builds.

Tests: unit and integration tests covering diff filtering (leaf crate edit, base-crate reverse-dep expansion, external target `src_path`, `benches/`-only edit, `exclude_units`, `--all`, `--only` on a clean checkout, unambiguous package IDs), manifest rejection of `QUEST_CRATE` while accepting wrapper commands without literal batch-variable names in `run`, batched miss execution (all-hit skips Cargo, mixed hit/miss runs only misses in one invocation, exit 0 rejects missing/malformed/failing JUnit before caching anything), and strict-completeness partial-failure caching (caches locally only crates whose complete target set passed; caches nothing on compile error, signal/abort, missing test binary, or non-JUnit test; never uploads partial passes from merge-queue runs).

## Required

- [Replace quest run with quest test and split tests and setup tables](/quest/m1/quest-test/rename-quest-test.md) - establishes the `quest test` schema and runner

## Related

- [Separate diff-selection triggers from cache digests for flake and lockfiles](/quest/m1/quest-test/semantic-invalidation.md) - complements Cargo caching with semantic Nix devShell invalidation
- [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md) - shares per-crate passes across worktrees and after merging `main`
- [Diff-scoped JS/TS workspace selection and batched miss execution](/quest/m1/quest-test/js-workspace-selection.md) - implements the `"js"` side of `workspace = "cargo" | "js"`
