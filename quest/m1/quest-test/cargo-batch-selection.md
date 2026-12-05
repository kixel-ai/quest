# [S] Cache passing crates of a failed Cargo batch

## Goal

When a `workspace = "cargo"` test's batch of cache-missed crates exits non-zero, still record a local pass for each crate whose JUnit XML proves it ran completely and passed, so a failure in one crate does not rerun every crate batched with it. Report-derived partial passes stay local (or on protected post-landing OIDC runs) and are never uploaded from merge-queue runs, whose uploads require a directly observed, report-valid exit-0 run per [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md).

## Plan

Decided 2026-12-04 (maintainer, `/quest-plan`): cache individually passing crates of a failed batch by parsing JUnit XML strictly, when compilation succeeded, no abort/signal/`--fail-fast` cut the batch short, and every expected test target of that crate is accounted for with zero failures or errors (rejected: caching nothing on batch failure; best-effort partial caching without target completeness checks).

Diff-scoped selection, `exclude_units`, batched miss execution, and per-crate JUnit attribution on exit 0 landed with `workspace = "cargo"` (`packages/cli/src/test.ts`'s `attribute`, core's `splitJunit`).

Found while implementing (2026-12-05): nextest's JUnit omits tests that its fail-fast cancelled and binaries with zero tests, and nextest has no environment override for fail-fast (only `--no-fail-fast` and `--max-fail` on its command line, or the profile's `fail-fast`). Checked against cargo-nextest 0.9.151: after one failure under fail-fast, the report lists only the failed test, with the root's `tests` counting only tests that ran. So "every expected target appears" can neither prove a crate's binaries ran every test nor accept a crate whose library has no unit tests. How to establish completeness is an open decision on the PR that defers this work.

Implementation notes:

- Eligibility: the task declares `junit`; the batch exited 100 (nextest's test-failure code, unlike 101 for a build failure) rather than from a signal, `quest test --fail-fast`, or cancellation.
- Record partial passes through a path the remote uploader never takes.

Tests: caches locally only crates whose complete test set passed; caches nothing on compile error, signal/abort, fail-fast cancellation, missing test binary, or a non-JUnit test; never uploads partial passes from merge-queue runs.

## Related

- [Separate diff-selection triggers from cache digests for flake and lockfiles](/quest/m1/quest-test/semantic-invalidation.md) - complements Cargo caching with semantic Nix devShell invalidation
- [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md) - shares per-crate passes across worktrees and after merging `main`
- [Diff-scoped JS/TS workspace selection and batched miss execution](/quest/m1/quest-test/js-workspace-selection.md) - implements the `"js"` side of `workspace = "cargo" | "js"`
