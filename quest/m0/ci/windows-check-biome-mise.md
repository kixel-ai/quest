# [S] Pin Biome in mise and run it in Windows windows-check

## Goal

Run `biome check --error-on-warnings .` as part of `windows-check` on native Windows using a `biome` version pinned in `mise.toml` and `mise.lock` that is tested to match the Nix `format` dev shell's Biome version, so formatting and lint errors fail locally on Windows before reaching the merge queue.

Non-goals: adding `@biomejs/biome` to `package.json` / `bun.lock`, porting `shfmt` or `nixfmt` to Windows (they remain queue-only and documented as such), or changing the Linux/macOS `[tests.format]` Nix task.

## Plan

Decided 2026-12-26 (maintainer, `/quest-import`): ✅ pin `biome` in `mise.toml` + `mise.lock` matching the Nix shell's Biome version with a parity test and run `biome check --error-on-warnings .` in `windows-check` (rejected: adding `@biomejs/biome` as a `package.json` devDependency; waiting for `quest-run-and-language-recipes.md`).

Implementation:

- **Pin Biome in `mise.toml` and `mise.lock`**:
  - Add `biome = "<version>"` to `mise.toml` matching `pkgs.biome` in the Nix flake (currently `2.6.10`) and regenerate `mise.lock` (`mise lock`) so all platforms (including `windows-x64` and `windows-arm64`) resolve the pinned binary deterministically.
- **Keep Nix and `mise` Biome versions locked together**:
  - Add a version-parity check (extending `scripts/bun-version.test.ts` or adding a sibling check under `nix/checks/` and `scripts/`) asserting that `mise.toml`'s `biome` version, every `mise.lock` `biome` entry, and the Nix `format` shell's `pkgs.biome.version` match, so a `nixpkgs` bump cannot silently drift from Windows.
- **Run Biome in `windows-check` (`quest.toml`)**:
  - Update `[tests.windows-check]` (`quest.toml`) to run `biome check --error-on-warnings .` alongside `bun run check`. If [mise-windows-toolchain-cache.md](/quest/m0/ci/mise-windows-toolchain-cache.md) has already switched `windows-check` to `toolchain = "mise"`, invoke `biome` directly from the mise-managed `PATH`; otherwise invoke `mise exec -- biome check --error-on-warnings .` (since Windows source builds and CI's `setup-mise` already require `mise`).
- **Docs (`docs/windows.md`, `CONTRIBUTING.md`)**:
  - Document in `docs/windows.md` that Windows `just check` runs Biome alongside `tsc -b` via the pinned `mise` toolchain, and explicitly note that `shfmt` and `nixfmt` remain merge-queue-only.
- **Verification**:
  - Run `just check` and `just test` on Windows and verify a deliberate Biome formatting violation fails `just check` locally; confirm the version-parity test passes and fails when `mise.toml` is perturbed.

## Hosts

- windows - verify `just check` installs and runs the pinned `mise` Biome binary natively on Windows

## Closes

- [#2674](https://github.com/kixel-ai/quest/issues/2674)

## Related

- [Adopt mise-backed Windows tasks and remote cache after rollout](/quest/m0/ci/mise-windows-toolchain-cache.md) - switches `windows-*` tasks to `toolchain = "mise"` after Worker and host rollout
- [Replace just with quest run and built-in language recipes in quest.toml](/quest/m0/ci/quest-run-and-language-recipes.md) - unifies cross-platform `[recipes]` tasks
