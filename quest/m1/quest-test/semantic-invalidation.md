# [S] Separate diff-selection triggers from cache digests for flake and lockfiles

## Goal

Stop unrelated edits to `flake.nix`, `flake.lock`, `nix/`, and (for JS workspace tests) `bun.lock` / root `package.json` from busting unaffected cache digests: treat them as diff-selection triggers so tests still check their cache, while letting semantic fingerprints (`devShells.default`'s `.drv` path without raw flake-byte hashing, and resolved per-package closures) decide cache hits, and keeping explicit root manifest/lockfile inputs on generic tests that invoke root-installed tools.

## Plan

Decided 2026-12-04 (maintainer, `/quest-plan`):

- ✅ Keep flake and lockfile changes as diff-selection triggers only where a semantic fingerprint covers the test, letting semantic fingerprints (`devShell` `.drv` + resolved workspace closures) decide cache hits (rejected: keeping `invalidate_all` hashing raw files into every digest).

Implementation notes:

- Cargo already excludes raw `Cargo.toml`/`Cargo.lock` bytes from per-crate digests (`packages/cli/src/task-cache.ts`), so this quest focuses on the remaining gaps: Nix devShells and root Bun manifests/lockfiles.
- Remove the raw `flakeHash` (`builtins.readFile flake.nix` + `flake.lock`) from `devShells.default`'s `shellHook` in `nix/mk-flake.nix` so a comment edit in `flake.nix` or an unrelated flake output/input bump does not change the fingerprinted shell derivation. Preserve the cross-checkout `QUEST_DEV_SHELL` guard without hashing raw `flake.nix`/`flake.lock` bytes into the derivation (for example by stamping a checkout-independent shell identity or validating the entered shell against `devShell().derivation` in `quest`).
- Separate diff-selection triggers from raw cache-digest inputs in `manifest.ts` and `task-cache.ts`:
  - When `flake.nix`, `flake.lock`, or `nix/` changes in the git diff, trigger selection for Nix tests so they evaluate `devShells.default` and check the cache without hashing those raw files into every Nix test's digest. A test that explicitly lists the edited `.nix` file in its own `paths` or `inputs` (such as `format` running `nixfmt --check`) still includes that file in its digest and re-runs; tests that consume `nix/` only indirectly through the shell hit the cache when the derivation is unchanged.
  - Keep root `package.json` and `bun.lock` as explicit `inputs` (or non-workspace `invalidate_all`) for generic tests that run root-installed JS/Bun tools (`format`, `tsc`, `tsc-*`, `quest-check`, `test`, `test-server`, `lifecycle-*`) so bumping `typescript`, `prettier`, or a shared root dependency never replays stale passes. Only workspace-aware tests (`workspace = "js"`, added in [Diff-scoped JS/TS workspace selection and batched miss execution](/quest/m1/quest-test/js-workspace-selection.md)) skip raw `bun.lock`/root `package.json` in favor of their resolved per-package closures.
- Update this repository's `quest.toml` to remove `flake.nix`, `flake.lock`, and `nix/` from raw `invalidate_all`, while retaining explicit root `package.json` and `bun.lock` inputs for generic root-tool tests.

Tests: unit and integration tests proving (1) a `flake.nix` comment edit or `nix/` edit that leaves `devShells.default`'s `.drv` unchanged gets cache hits on Nix tests that consume the shell indirectly, while a test whose own `paths` match the edited file (such as `format`) misses and re-runs; (2) a `flake.nix` edit that changes `devShells.default`'s `.drv` misses and re-runs Nix tests; (3) a root `package.json`/`bun.lock` bump still invalidates generic root-tool tests such as `tsc` and `format`.

## Required

- [Replace quest run with quest test and split tests and setup tables](/quest/m1/quest-test/rename-quest-test.md) - establishes the `quest test` manifest and runner layout
