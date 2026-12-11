# Restructure workspace packages, CLI modules, tests, and tooling

## Goal

Enforce clean workspace boundaries across `packages/` with zero cross-package relative imports, verify that every package builds, lints, type-checks, and runs its own test suite under `workspace = "js"`, and update `AGENTS.md` and `docs/` to match the final repository layout and tooling.

Non-goals: changing public CLI commands, Nix flake outputs, wire formats, or reusable GitHub Actions workflows; dropping `justfile` or `nix/lock.nix`; or moving internal services out of `packages/`.

## Plan

- Add an automated boundary check (Biome `noRestrictedImports` or a workspace unit test) that rejects any relative import crossing out of its own `packages/<name>/` directory, and verify zero `src/shared/` cross-package shims remain in `packages/`, `nix/package.nix`, `nix/server.nix`, or `quest.toml`.
- Update `AGENTS.md`, `CONTRIBUTING.md`, and `docs/` to document the final package graph (`packages/{core,github,protocol,cli,test-support,server,cache,land}`), `packages/cli/assets/`, root Biome (`just fix`), `tsc -b`, and `quest test --tag`.
- Verification: `just check`, `just test`, and `nix flake check` pass cleanly.
