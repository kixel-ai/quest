# [M] Sync and check mise.toml and mise.lock from flake.nix

## Goal

Add `quest mise [--check]` so any repository with a `flake.nix` dev shell can sync and offline-verify `mise.toml` and `mise.lock` from `flake.nix` (with zero per-repo config, strict failure on unclassified devShell packages, `pkgs.mise` in `quest.lib.mkFlake`, and self-adoption in `quest`).

Non-goals: replacing Nix on Linux or macOS, managing Rust outside `rust-toolchain.toml`, or packaging native C/C++ libraries in `mise`.

## Plan

Decided 2026-12-06 (maintainer, `/quest-import`):

- **Triage & Goal:** ✅ Plan `#1467` in `m1` with the Goal above (rejected: Close/Drop).
- **Per-repo config & wrapped host tools:** ✅ Keep `quest mise` zero-config via a single central mapping and ignore table in `quest`, keeping wrapped host tools (where `pname` is null, such as token-reading `bws` wrappers) out of `mise.toml` (rejected: per-repo skip/map config).
- **Unclassified devShell packages:** ✅ Fail `quest mise --check` on any devShell package neither mapped nor explicitly ignored, accepting that adding a new package to a repository's `flake.nix` requires classifying it in `quest` and bumping `quest` (rejected: warn-only on sync).
- **`mise` in Nix dev shells:** ✅ Include `pkgs.mise` in `quest.lib.mkFlake`'s dev shell and `quest`'s own `flake.nix` so `quest mise` always has `mise` on `PATH` inside `nix develop` (rejected: require `mise` on host `PATH`).

Implementation guidance:

- Add `packages/cli/src/mise.ts` and register `quest mise [--check] [--no-lock] [--platform <list>] [--shell <name>]` in `packages/cli/src/main.ts`; update `README.md` examples to stay consistent with `--help`.
- Evaluate `<top>#devShells.<system>.<shell>` with `nix eval --json` to read `(pname, version, name)` from `nativeBuildInputs` and `buildInputs` without requiring changes to `flake.nix`.
- Maintain a central `NIX_TO_MISE` mapping table (core, `aqua:`, `github:`, and `version_prefix` tools such as `cargo-audit`, `cargo-hakari`, and `bws`) and an explicit `IGNORED_PNAMES` set (Rust toolchains from `rust-toolchain.toml`, Python runtimes via `uv`, host/POSIX tools, Nix-only and Linux-only tools including `clickhouse`, C/C++ libraries, wrapped host tools where `pname` is null, and commit-rev bootstrap/merge-driver pins like `quest` itself, which Dependabot bumps to untagged `main` commits and contributors install separately via `quest-installer.sh` or `mise`).
- Replace only `[tools]` in `mise.toml` (preserving `[settings]`, `[env]`, and `[tasks]`), defaulting `[settings].lockfile_platforms` on initial generation to `["linux-x64", "linux-arm64", "macos-arm64", "windows-x64"]` (matching the locked platforms documented in `CONTRIBUTING.md`; platforms an upstream release lacks are skipped by `mise lock` with a warning, while Linux/macOS-only tools stay in `IGNORED_PNAMES`), and run `mise -y -C <top> lock --platform <platforms>` with stdin ignored.
- On `--check`, make no GitHub or `mise` network calls (relying on already-fetched flake inputs, as inside the dev shell) and fail loudly with the exact regeneration command (`quest mise`, or `bun run --silent quest mise` in `quest`'s own checkout where the dev shell's `quest` is `questPinned`) if `mise.toml` is missing or drifted from `flake.nix`, if `mise.lock` is missing or out of sync with `mise.toml` (unless `--no-lock`), or if any devShell package with a `pname` is neither in `NIX_TO_MISE` nor `IGNORED_PNAMES`. On weekly Dependabot `nix` bumps (`.github/dependabot.yml`), the merge queue's land fixer regenerates `mise.toml` and `mise.lock` as a mechanical lockfile update per `CONTRIBUTING.md` (the same path that handles `bun-version` bumps), or a maintainer runs `bun run --silent quest mise` locally.
- Add `pkgs.mise` to `nix/mk-flake.nix`'s default dev shell (which `quest`'s own `flake.nix` uses) and update `flake.nix`'s `mk-flake` check if needed.
- Self-adopt `mise.toml` and `mise.lock` in `quest`, add a gate task in `quest.toml` running `bun run --silent quest mise --check` (the checkout's CLI, not the dev shell's `questPinned`, as `[tests.quest-check]` does) with `paths` covering `packages/cli/`, `flake.nix`, `flake.lock`, `mise.toml`, and `mise.lock` so mapping or checker edits invalidate cached passes, and document the `mise install --locked` contributor path and supported platforms in `CONTRIBUTING.md`.
- Add unit tests in `test/mise.test.ts` covering mapping, TOML section preservation, lock verification, strict unclassified-package failure, and stubbed sync/check runs; verify `just check`, `just test`, and a cold `mise install --locked` into a fresh `MISE_DATA_DIR`.

## Closes

- [#1467](https://github.com/kixel-ai/quest/issues/1467)
