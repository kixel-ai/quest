# [L] Auto-detected managed configs and drift checks in quest init and quest check

## Goal

Eliminate config drift across repositories by having `quest init` write and update canonical shared configs (auto-detected from root manifests) and having `quest check` fail when managed configs drift or repo-owned configs violate required invariants.

## Plan

Extend `planInit` / `stubFindings` (in `packages/core/src/core/init.ts` and `packages/cli/src/setup.ts`) with auto-detected repository config management:

- **Auto-detection**: inspect root manifests (`Cargo.toml`, `package.json`/`tsconfig.json`, `pyproject.toml`, `flake.nix`, `.github/`), matching `quest.lib.mkFlake`.
- **Pure quest-owned root files** (written/updated by `quest init`, exact-match checked by `quest check`, preserving user edits only via explicit opt-out or clean refusal on unrecognized content):
  - `.editorconfig` (tab indent width 4, 120 cols, 2-space YAML/Markdown/Nix, 4-space shell with `switch_case_indent`, standard ignore globs).
  - `.envrc` (pinned `nix-direnv` 3.1.0 + `use flake`, when `flake.nix` exists).
  - `.gitattributes` (managed `* text=auto eol=lf` alongside `quest/** merge=quest`).
  - `.rustfmt.toml` (`hard_tabs = true`, `max_width = 120`, when `Cargo.toml` exists; flag duplicate `rustfmt.toml`).
  - `.github/actionlint.yaml` and `.github/zizmor.yml` baselines (when `.github/workflows/` exists).
- **Inherited base configs** (managed under `.quest/`, synced by `quest init`, drift-checked by `quest check`):
  - `.quest/biome.jsonc` (when Biome is used): `vcs.useIgnoreFile`, 120-col tabs, `noImportCycles` (`ignoreTypes: true`), `noFloatingPromises`, `noMisusedPromises`, `useExhaustiveSwitchCases`, Markdown/YAML formatter disabled. Root `biome.jsonc` holds `"extends": ["./.quest/biome.jsonc"]` plus repo-specific excludes/overrides.
  - `.quest/tsconfig.json` (when TS is used): strict flags, `stripInternal`, `erasableSyntaxOnly`, `rewriteRelativeImportExtensions`, `declaration`, `declarationMap`. Root `tsconfig.json` extends `./.quest/tsconfig.json`.
- **Invariant checks on repo-owned configs** in `quest check` (for tools without native `extends`):
  - Rust: `.config/nextest.toml` sets `retries = 0` and `slow-timeout` with `terminate-after`; `Cargo.toml` sets `[workspace.lints.clippy] allow_attributes_without_reason = "warn"` and `[profile.dev] debug = "line-tables-only"`; `deny.toml` sets `yanked = "deny"`, `wildcards = "deny"`, `unknown-registry = "deny"`, `unknown-git = "deny"`; `.taplo.toml` has consistent formatting defaults.
  - GitHub: `.github/dependabot.yml` uses a cooldown and ignores `nixpkgs` when `flake.nix` follows `quest/nixpkgs`.
  - Keep existing repositories adopting Quest incrementally safe (clear diagnostics pointing to `quest init`, no silent clobbering of customized files).

Tests: core `planInit` and CLI `init`/`check` tests covering Rust, TS, Python, mixed, and non-Nix repos, drift detection, and idempotent reruns.
