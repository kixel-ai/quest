# [S] Fix mise lock TUF trust-root provenance failure on macOS

## Goal

Diagnose why Nix-packaged `mise lock` fails GitHub artifact attestation verification (`could not load the TUF trust root needed to verify the signature`) on macOS arm64 by comparing same-version upstream binaries, `pkgs.mise`, and a Linux control, and either fix the dev shell's `pkgs.mise` packaging/pin in `nix/mk-flake.nix` (keeping attestation verification enabled) or prepare an upstream bug report if the upstream binary fails identically.

Non-goals: disabling `MISE_AQUA_GITHUB_ATTESTATIONS` or `MISE_GITHUB_ATTESTATIONS` in `quest mise` or weakening `checkLock`'s required-platform coverage.

## Plan

`packages/cli/src/mise.ts` itself has no bug: it runs `mise -y -C <top> lock --platform ...` and `checkLock` catches omitted tools cleanly. However, `nix/mk-flake.nix` ships `pkgs.mise` into every `quest.lib.mkFlake` dev shell, so broken provenance verification in `pkgs.mise` on macOS arm64 blocks `quest mise` lock updates across repositories.

- Run a controlled comparison on macOS arm64 with clean `MISE_CACHE_DIR` and attestation verification enabled against one real attested asset (e.g. `aqua:cli/cli` or `aqua:FiloSottile/age`):
  - `pkgs.mise` from Nix vs the same-version upstream arm64 release binary from `jdx/mise`.
  - If both fail identically on macOS arm64, run a Linux control (for example over SSH or CI) to separate a macOS-specific upstream bug from a nixpkgs packaging gap (such as missing embedded TUF root or TLS roots).
- If it is a nixpkgs packaging gap fixable via an overlay or pin (similar to `nixpkgs-bun` in `flake.nix`), apply the clean fix in `flake.nix` / `nix/mk-flake.nix` and verify `quest mise` regenerates `mise.lock` on macOS arm64 with attestation verification enabled.
- If the upstream release binary fails identically on macOS arm64, document the minimal repro and ask the maintainer before filing upstream (per `AGENTS.md`'s rule on posting outside `kixelated`, `moq-dev`, and `kixel-ai`).
- Verification: `just check` and `just test` pass, plus verified `mise lock` run on macOS arm64 with attestations enabled.

## Hosts

- macos - reproduce and compare `pkgs.mise` vs upstream arm64 release on macOS

## Closes

- [#1659](https://github.com/kixel-ai/quest/issues/1659)
