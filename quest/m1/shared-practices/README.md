# Shared practices and drift-free repo setup

## Goal

Move every remaining generic best practice from `moq-dev/moq` and sibling repositories into `quest` so every repository gets canonical agent context, Nix dev shells, formatters, static hygiene checks, managed configs, and new-repo scaffolding without setup drift.

## Plan

Decided 2026-12-06 (maintainer):

- **Layered anti-drift**: (1) zero-copy where possible (context packs, `REVIEW.md`, `quest.lib.mkFlake` language presets, built-in CLI hygiene checks, reusable workflows), (2) `quest init` owns pure root configs and `.quest/` base configs that root `biome.jsonc` / `tsconfig.json` inherit via `extends`, and (3) `quest check` fails on drift in managed files and verifies required invariants on repo-owned configs (`Cargo.toml`, `.config/nextest.toml`, `deny.toml`, `.taplo.toml`, `.github/dependabot.yml`, `pyproject.toml`, `.fallowrc.jsonc`) (rejected: generating every root file directly from `quest.toml`; one-time scaffolding without managed base files).
- **Always auto-detect languages**: detect languages from root manifests (`Cargo.toml`, `package.json`/`tsconfig.json`, `pyproject.toml`, `.github/`) everywhere (`quest.lib.mkFlake`, `quest init`, `quest check`, `quest hook`), with optional overrides only when needed, rather than requiring a manual `[repo] languages` list in `quest.toml`.
- **Full migration**: expand `rust`, `ts`, `REVIEW.md`, and `CONTEXT.md`; add lazy `python`, `shell`, `docs`, and `ci` context packs; build `moq`'s generic static hygiene checks into `quest`; and add `quest new` for bootstrapping fresh repositories.

Phase 1 (context packs, `REVIEW.md`/`CONTEXT.md`, and `quest.lib.mkFlake` auto-detected language presets) lands alongside this epic. The remaining child quests deliver built-in hygiene checks, managed/invariant-checked configs, and `quest new`.
