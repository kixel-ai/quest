# [M] Export per-language dev shells from mkFlake and add optional dev_shell key to quest.toml

## Goal

Isolate task-cache invalidation across languages and unrelated CLI tool bumps by having `quest.lib.mkFlake` export lightweight per-language dev shells alongside `devShells.default`, and adding an optional `dev_shell = "<name>"` key on `[tests.<name>]` and `[setup.<name>]` in `quest.toml` so each Nix task keys its digest and environment on its own shell's derivation rather than one monolithic `devShells.default`.

Non-goals: dropping `devShells.default` (interactive development and `nix develop` keep the full shell), breaking existing `quest.toml` files that omit `dev_shell` (they continue defaulting to `"default"`), renaming `[repo].shell` (the path-pattern list selecting Nix tasks), or changing non-Nix (`nix = false`) task digests.

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit + PR #1790 review fixes):

- ✅ **Per-task toolchain shell keys (`dev_shell`):** add an optional `dev_shell` key in `quest.toml` (default `"default"`, named distinctly from `[repo].shell`) backed by per-language `devShells.<system>.<name>` outputs from `nix/mk-flake.nix`, isolating Rust, JS/TS, Python, and shell-lint caches from unrelated tool bumps like `gh`, `direnv`, `quest`, or `zizmor` (rejected: reusing the `shell` key name which collides with `[repo].shell`; stripping interactive CLIs into a second monolithic CI shell, where Rust bumps still wipe JS caches; keeping a single `devShells.default.drvPath`).

Implementation design (`nix/mk-flake.nix`, `packages/core/src/core/manifest.ts`, `packages/cli/src/test.ts`, `packages/cli/src/task-cache.ts`, `quest.toml`, `flake.nix`, `README.md`):

1. **Per-language shells in `nix/mk-flake.nix`:**
   - Export language-scoped dev shells derived from the existing auto-detected/configured presets alongside `devShells.<system>.default` (for example `rust`, `js`, `py`, `lint`), composing cleanly with repo-specific named shells already supported via `perSystem`'s `own.devShells` (`mk-flake.nix:232`, such as `server` for ClickHouse) without pulling interactive tools (`gh`, `direnv`, `quest`, `token-max`) into language derivations.
   - Keep `devShells.<system>.default` as the union of all enabled shells + interactive tools so `nix develop` remains unchanged for humans and agents.
   - Verify drvPath invariance in `flake.nix`'s `checks.mk-flake`: bumping a Rust-only input or an interactive CLI must not change `devShells.<system>.js.drvPath`.
2. **Optional `dev_shell` key in `quest.toml` (`manifest.ts`, `test.ts`, `task-cache.ts`):**
   - Accept optional `dev_shell = "<name>"` (valid flake attr name, default `"default"`) on `[tests.<name>]` and `[setup.<name>]`. Reject `dev_shell` when `nix = false`.
   - Resolve `nix path-info --derivation .#devShells.${system}.${devShell}` lazily only for the unique shell names referenced by selected tasks (caching each shell's captured environment independently by `drvPath`).
   - Key each task's pass digest on its own resolved shell `drvPath`; existing `after` digest composition continues propagating prerequisite setup/task shell changes transitively into downstream consumers.
   - Ensure `[repo].cache` in `quest.toml` / `quest cache push` publishes the named shells declared by `quest.toml` to `nix.kixel.quest` so CI runners substitute them without building.
3. **Dogfood & verify:**
   - Adopt per-language `dev_shell` entries in `quest`'s own `quest.toml` (e.g., `js` for `tsc`/`test`/`format`, `server` for ClickHouse tests, `lint` for `actionlint`/`shellcheck`).
   - Add manifest, `test.test.ts`, and `checks.mk-flake` tests verifying both that changing one named shell leaves independent tasks (with no direct or transitive `after` dependency on it) cached AND that changing a prerequisite setup shell invalidates dependent consumers.
   - Document `dev_shell` in `README.md`.

## Required

- [Eliminate quest test hashing, parsing, and worktree env-cache overhead](/quest/m0/ci/test-engine-overhead.md) - establishes the worktree-safe per-`drvPath` dev-shell env caching that multi-shell resolution builds on
