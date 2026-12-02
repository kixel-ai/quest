# [XS] Scope check.yml main pushes to CLI inputs and drop the full dev shell

## Goal

`.github/workflows/check.yml` runs on `main` pushes only when CLI build inputs or its check scripts change, and runs `scripts/lifecycle-check.sh` with only the pinned tools it needs rather than entering the full ClickHouse Nix dev shell, so unrelated `quest/` pushes stop cancelling real native CLI checks and wasting Linux/macOS runner minutes.

Non-goals: dropping coverage of installing the Nix package, verifying its embedded commit, or native process ownership (`scripts/gate-check.sh`) on Linux and macOS.

## Plan

`.github/workflows/check.yml` currently triggers on every push to `main` with `cancel-in-progress: true` and no `paths:` filter, and runs `lifecycle-check.sh` inside `nix develop` (pulling in the entire dev shell including ClickHouse). As a result, over half of recent `main` Check runs were cancelled by unrelated Markdown or server pushes.

- Add a `paths:` filter to `on.push` in `.github/workflows/check.yml` covering every input that affects `.#quest` and the native lifecycle/gate checks (`packages/cli/**`, `packages/core/**`, `assets/**`, `nix/**`, `scripts/lifecycle-check.sh`, `scripts/gate-check.sh`, `flake.nix`, `flake.lock`, `package.json`, `bun.lock`, `bunfig.toml`, `tsconfig*.json`, `.github/workflows/check.yml`), keeping `workflow_dispatch` unfiltered.
- Replace `nix develop --command bash scripts/lifecycle-check.sh ...` with the minimal pinned tools `lifecycle-check.sh` actually needs (e.g. a lightweight flake shell or `nix shell` for its exact dependencies without ClickHouse), verifying all assertions in `scripts/lifecycle-check.sh` and `scripts/gate-check.sh` still pass on both `ubuntu-latest` and `macos-15`.

Tests: validate the workflow YAML and verify locally that `scripts/lifecycle-check.sh` and `scripts/gate-check.sh` pass under the trimmed tool environment; confirm `paths:` includes every input `.#quest` reads (including `assets/` and `packages/core/`).

## Closes

- [#1205](https://github.com/kixel-ai/quest/issues/1205)
