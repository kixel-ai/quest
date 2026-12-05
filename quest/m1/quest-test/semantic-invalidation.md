# [S] Keep raw flake bytes out of the dev shell's derivation

## Goal

Stop a `flake.nix` comment edit or an unrelated `flake.lock` bump from changing `devShells.default`'s `.drv`, so Nix tests the edit selects take their cached passes, while keeping the cross-checkout `QUEST_DEV_SHELL` guard.

## Plan

Decided 2026-12-04 (maintainer, `/quest-plan`):

- ✅ Keep flake and lockfile changes as diff-selection triggers only where a semantic fingerprint covers the test, letting semantic fingerprints (`devShell` `.drv` + resolved workspace closures) decide cache hits (rejected: keeping `invalidate_all` hashing raw files into every digest).

Selection and digests are already split: `flake.nix`, `flake.lock`, and `[repo] shell` paths select every Nix task without entering its digest. What remains:

- Remove the raw `flakeHash` (`builtins.readFile flake.nix` + `flake.lock`) from `devShells.default`'s `shellHook` in `nix/mk-flake.nix`. The hook compares it with the checkout's files as the shell is entered, so `nix develop ../other` run from this checkout names no checkout. No checkout-independent value in pure evaluation tells the two flakes apart without their bytes, so the guard has to move into `quest` (which must evaluate the checkout's shell to compare) or go.
- Test: a `flake.nix` comment edit leaves `nix path-info --derivation .#devShells.<system>.default` unchanged.

## Waiting

- Maintainer: How should `quest` keep the cross-checkout `QUEST_DEV_SHELL` guard once `nix/mk-flake.nix` stops hashing `flake.nix` and `flake.lock` into the dev shell's derivation? Today the shell hook compares a hash baked into the derivation with the checkout's files, which is what makes every flake edit change the derivation and miss every Nix test's cache.
  - Validate in quest (Recommended) - the hook names the nearest flake root unguarded; `inDevShell` compares the entered shell's `stdenv`, `buildInputs`, `nativeBuildInputs`, and `shellHook` with `nix derivation show` of the checkout's shell; free for cached `quest test` runs, which already evaluate it, and one evaluation for `quest fmt` and uncached runs, still cheaper than the `nix develop` fallback
  - Drop the guard - the hook names the nearest flake root; `nix develop ../other` from this checkout runs its uncached tasks and `quest fmt` with the other flake's tools, the same failure a stale shell already has; no cost
  - Keep the raw hash - no change; `nix/` edits already hit the cache, but `flake.nix` and `flake.lock` edits keep missing it
