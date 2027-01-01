# [M] Scope Cargo cache manifests to dependency closures and support per-crate pass caching

## Goal

Cut fleet-wide Rust test/clippy CPU burn (the dominant share of >5,600h/wk gated wall time across the top 12 repos) by eliminating two structural Cargo task-cache miss multipliers in `quest test`:

1. **Unrelated-crate manifest invalidation:** `packages/cli/src/ci/test.ts` currently hashes *every* `Cargo.toml` in the workspace (`cargoWorkspaceFor(task).manifests`) into every Cargo batch's `cargoGraph`, invalidating cached passes for untouched crates whenever any unrelated sibling crate edits its `Cargo.toml`.
2. **Multi-PR merge-queue batch & partial-failure cache cliffs:** Cargo tasks currently hash and execute all selected crates as one monolithic batch key, so (a) a merge-queue batch of 3–8 disjoint PRs misses every warm pass those PRs already cached locally or on the tailnet, (b) bisecting a failed batch misses both halves, and (c) failing 1 of 15 crates in a local run records 0 cached passes for the 14 passing crates.

Non-goals: introducing false cache hits under Cargo resolver v1 or workspace feature unification, adding custom Cargo config/flag emulators (being deleted in [cut-test-build-system-emulators.md](/quest/m0/ci/cut-test-build-system-emulators.md)), or running multiple `cargo` processes concurrently against the same shared target directory lock.

## Plan

- **Narrow `cargoGraph` to the root workspace manifest + selected crates' transitive closure manifests (fail-closed on resolver v1 and workspace feature unification):**
  - Read the root `Cargo.toml` directly (`cargo metadata` does not expose workspace resolver): infer resolver v2/v3 from `package.edition >= 2021` **only** when the root manifest has a `[package]` section; for virtual workspaces (no `[package]`), require an explicit `[workspace] resolver = "2"` or `"3"`.
  - Also inspect active Cargo config for `resolver.feature-unification`: if set to `"workspace"` (or any value other than unset / `"package"` / `"selected"`), or if resolver is v1 / indeterminate, fall back fail-closed to hashing all workspace `Cargo.toml` manifests as today.
  - Otherwise (resolver v2/v3 without workspace feature unification), hash `Cargo.lock`, the workspace root `Cargo.toml`, and only the `Cargo.toml` manifests of crates in the selected units' transitive workspace dependency closure.
- **Per-crate Cargo caching and serial execution (pending the `## Waiting` choice below):**
  - When per-crate mode is active on a Cargo task (and no shared single-file report collides), key, look up, and cache each selected crate independently on its own `(crate, packages, transitive closure manifests, Cargo.lock, files, after)` digest.
  - Execute the cache-missed crates **serially inside a single gate reservation** (`QUEST_CARGO_PACKAGES="-p <id>"` one crate after another, never launching parallel `cargo` processes that block on Cargo's exclusive target-dir lock while holding N idle 4-CPU / 4-GiB leases). Because each crate runs with its own `-p <id>`, its feature unification set is identical whether executed solo on a developer host, inside a 6-PR merge-queue batch, or during a queue bisect, while `mbx` already shares compiled artifacts across invocations.
  - On partial failure, every crate that passed before or beside the failure still records its pass so retries re-run only the failed crate.
- **Documentation & tests:**
  - Document the resolver v2/v3 + `feature-unification` manifest scoping rules (and any new `quest.toml` field if chosen) in `docs/caching.md` and `docs/ci.md`.
  - Add soundness tests in `packages/cli/test/test-cargo.test.ts` verifying: (1) editing an unrelated sibling crate's `Cargo.toml` does not invalidate a cached crate under explicit `[workspace] resolver = "2"` or root-package `edition = "2021"`, while editing root `[workspace.dependencies]` or a transitive dep manifest does, (2) a virtual workspace with `edition = "2021"` members and no `[workspace] resolver` falls back fail-closed to all manifests, (3) `resolver.feature-unification = "workspace"` falls back fail-closed to all manifests, and (4) per-crate mode hits warm solo passes inside a multi-crate batch, executes misses serially under one gate lease, and preserves passing crates on partial failure.
  - Run `just gate`.

## Waiting

- Maintainer: How should `quest test` expose per-crate Cargo pass caching alongside the automatic resolver v2/v3 manifest scoping?
  - Add opt-in `per_unit = true` on `[tests.*]` (`workspace = "cargo"`) running cache-missed crates serially under one gate lease (Recommended) - unlocks cross-host, merge-queue batch, bisect, and partial-failure pass reuse for heavy Rust test suites without adding serial `cargo` startup overhead to small-crate repos that don't want it
  - Narrow only the resolver v2/v3 manifest hashing and keep monolithic Cargo batch execution (no new `quest.toml` key) - zero schema surface, leaving multi-PR merge-queue batch misses and partial-failure re-runs as-is
  - Make serial per-crate Cargo caching the default for `workspace = "cargo"` tasks without a shared report file (no new `quest.toml` key) - zero config for every repo, trading off extra per-crate `cargo` invocation overhead on cold runs

## Related

- [Cut build-system emulators from quest test back to coarse fail-closed hashing](/quest/m0/ci/cut-test-build-system-emulators.md) - touches `packages/cli/src/ci/cargo-cache.ts` and `docs/caching.md`
- [Decompose ci/test.ts, shell-cache.ts, and core/manifest.ts into pure testable cores](/quest/m1/cli-redesign/split-ci-test-and-manifest-monoliths.md) - splits `test.ts` and `manifest.ts`
