# [S] Separate diff-selection triggers from cache digests for flake and lockfiles

## Goal

Stop unrelated edits to `flake.nix`, `flake.lock`, `nix/`, `Cargo.lock`, and `bun.lock` from busting every test's cache digest: treat them as diff-selection triggers so affected tests check their cache, while letting semantic fingerprints (`devShells.default`'s `.drv` path, resolved `cargo metadata` crate closures, and resolved `bun.lock` package closures) decide cache hits.

## Plan

Decided 2026-12-04 (maintainer, `/quest-plan`):

- ✅ Keep flake and lockfile changes as diff-selection triggers only, letting semantic fingerprints (`devShell` `.drv` + resolved Cargo/JS closures) decide cache hits (rejected: keeping `invalidate_all` hashing raw files into every digest).

Implementation notes:

- Separate diff-selection triggers from raw cache-digest inputs in `manifest.ts` and `task-cache.ts`:
  - Nix tests already hash `devShells.default`'s `.drv` path into their digest. When `flake.nix`, `flake.lock`, or `nix/` changes in the git diff, select Nix tests so they evaluate `devShells.default` and check the cache, without hashing those raw files into each test's digest. An edit to a NixOS module or package output that leaves `devShells.default` unchanged then hits the cache in milliseconds instead of re-running the suite.
  - Likewise, when `Cargo.lock` or `bun.lock` changes in the git diff, trigger selection for Cargo/JS workspace tests without hashing the raw lockfile bytes into every unit's digest; each unit's semantic closure decides whether it actually misses.
  - Keep `[repo] invalidate_all` strictly for files that genuinely affect every test without a semantic fingerprint (such as `bunfig.toml` or global runtime config).
- Update this repository's `quest.toml` to remove `flake.nix`, `flake.lock`, `nix/`, `package.json`, and `bun.lock` from raw `invalidate_all` once semantic triggers cover them.

Tests: unit and integration tests proving (1) a `nix/` edit that leaves `devShells.default`'s `.drv` unchanged selects Nix tests and gets cache hits on all of them; (2) a `flake.nix` edit that changes `devShells.default`'s `.drv` misses and re-runs them; (3) a `Cargo.lock` edit changing only crate B's resolved deps hits crate A's cache and re-runs only crate B.

## Required

- [Replace quest run with quest test and split tests and setup tables](/quest/m1/quest-test/rename-quest-test.md) - establishes the `quest test` manifest and runner layout
