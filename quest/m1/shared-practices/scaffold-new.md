# [M] Add quest new to bootstrap drift-free repositories

## Goal

Provide `quest new <dir>` so creating a new repository stamps out a complete, idiomatic setup (flake, CI manifest, justfile, agent docs, workflows, and language starter manifests) wired directly to `quest`'s zero-copy and managed layers so it starts ready and cannot drift.

## Required

- [hygiene-checks](/quest/m1/shared-practices/hygiene-checks.md) - generated `quest.toml` runs `quest`'s built-in hygiene checks
- [managed-configs](/quest/m1/shared-practices/managed-configs.md) - `quest new` delegates shared configs to `quest init` so nothing is one-off copy-paste

## Plan

Add `quest new <dir>` (supporting repeatable `--lang <rust|ts|python>` or flags `--rust`, `--ts`, `--python`, plus `--name` / `--description`):

- Initialize a clean Git repository in `<dir>` (refusing a non-empty directory unless empty/uninitialized).
- Write minimal, canonical starter files:
  - `flake.nix` calling `quest.lib.mkFlake` with `nixpkgs.follows = "quest/nixpkgs"` and `nix.kixel.quest` `nixConfig`.
  - `quest.toml` with `[repo] cache = ["devShells.default"]` and standard gate tasks (`format`, `quest-check`, `actionlint`, plus auto-matched Rust/TS/Python tasks).
  - `justfile` with thin `check`, `test`, `gate`/`ci`, `fix` recipes delegating to `quest test` and `quest fmt`.
  - `AGENTS.md`, `CONTRIBUTING.md`, `RISK.md`, `.gitignore`, and thin `.github/workflows/` callers (`nix-cache.yml` / `dependabot.yml`).
  - Minimal language starters when requested (`Cargo.toml` + `rust-toolchain.toml` + `.config/nextest.toml` + `deny.toml` + `.taplo.toml`; `package.json` + `biome.jsonc` + `tsconfig.json`; `pyproject.toml`).
- Run `quest init` inside the new directory so all skill stubs, audit stubs, `.editorconfig`, `.envrc`, `.rustfmt.toml`, `.gitattributes`, and `.quest/*` base configs are written by the same single source of truth that `quest check` enforces.

Tests: end-to-end tests creating bare, Rust, TS, Python, and mixed repos in a temp dir and verifying `quest check` passes immediately on the generated tree.
