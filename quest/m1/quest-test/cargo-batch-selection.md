# [M] Diff-scoped Cargo workspace selection and batched miss execution

## Goal

Replace `cargo = true` serial single-crate runs with `workspace = "cargo"` (plus optional `exclude_units`): filter workspace crates against the git diff using `cargo metadata` reverse dependencies, execute all cache-missed crates in one parallel Cargo invocation, cache every crate under its own individual digest on exit 0, and cache individually passing crates on partial batch failure only when JUnit XML proves complete execution of all expected test targets.

## Plan

Decided 2026-12-04 (maintainer, `/quest-plan`, superseding [Unified Nix-backed CI runner, flake helper, and shared workflows](/quest/m0/ci/README.md)'s 2026-11-27 one-crate-at-a-time execution):

- ✅ Replace `cargo = true` with `workspace = "cargo" | "js"` (implementing `"cargo"` here and `"js"` in [Diff-scoped JS/TS workspace selection and batched miss execution](/quest/m1/quest-test/js-workspace-selection.md)) plus optional `exclude_units` (such as `*-fuzz` crates), batching all cache-missed crates into one parallel Cargo invocation via `QUEST_UNITS` and unambiguous Cargo package ID arguments (such as `QUEST_CARGO_PACKAGES` carrying `-p <pkgid>` so workspace crates sharing a crates.io name never collide) (rejected: keeping `cargo = true` and adding `js = true`; diff filtering without batching).
- ✅ Cache each crate under its own individual digest (assuming additive Cargo features; non-additive feature checks like `no-async` or `media-defaults` stay isolated tests), and on a failed batch also cache individually passing crates by parsing JUnit XML strictly when compilation succeeded, no abort/signal/`--fail-fast` cut the batch short, and every expected test target of that crate is accounted for in JUnit with zero failures or errors (rejected: caching nothing on batch failure; keying digests on the exact batch set, which would prevent `main` CI from warming PR subsets; best-effort partial caching without target completeness checks).

Implementation notes:

- Extend `cargoWorkspace` in `packages/cli/src/task-cache.ts` to capture external target `src_path` directories (such as examples living outside a crate's folder, as in `moq`'s `test/interop/clients/rust/`) and distinguish crate-local `benches/` edits (selecting only the owning crate, not dependents).
- Filter expanded Cargo units against `changed` (transitive reverse dependencies of directly touched crates) unless `--all` or a workspace-wide trigger matched. Drop crates matching `exclude_units`.
- Look up every selected crate's digest in the cache up front. If all hit, replay cached reports without invoking Cargo. If one or more miss, run the test command once with all missed crates batched together.
- On exit 0, split/attribute any declared `junit` report per crate (by testsuite crate prefix, or store crate-scoped XML) and record each missed crate's pass under its own digest (and copy `--report <dir>/<test>/<crate>/junit.xml`).
- On non-zero exit, apply the strict completeness check: cache a crate only if the task declared `junit`, the process exited from test failures rather than compilation error or signal/abort/`--fail-fast`, and every expected testable target of that crate (from `cargo metadata` / nextest's target inventory) appeared in valid JUnit XML with zero failures or errors; otherwise cache nothing for that crate.
- Measure cold-cache and single-crate-edit wall and CPU time on a multi-crate workspace (such as `moq` or a representative multi-crate fixture) to verify cold caches execute one parallel build instead of N serial builds.

Tests: unit and integration tests covering diff filtering (leaf crate edit, base-crate reverse-dep expansion, external target `src_path`, `benches/`-only edit, `exclude_units`, `--all`, unambiguous package IDs), batched miss execution (all-hit skips Cargo, mixed hit/miss runs only misses in one invocation, exit 0 caches each missed crate individually), and strict-completeness partial-failure caching (caches only crates whose complete target set passed; caches nothing on compile error, signal/abort, missing test binary, or non-JUnit test).

## Required

- [Replace quest run with quest test and split tests and setup tables](/quest/m1/quest-test/rename-quest-test.md) - establishes the `quest test` schema and runner
- [Separate diff-selection triggers from cache digests for flake and lockfiles](/quest/m1/quest-test/semantic-invalidation.md) - keeps `Cargo.lock` edits from busting unaffected crates

## Related

- [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md) - shares per-crate passes across worktrees and after merging `main`
- [Diff-scoped JS/TS workspace selection and batched miss execution](/quest/m1/quest-test/js-workspace-selection.md) - implements the `"js"` side of `workspace = "cargo" | "js"`
