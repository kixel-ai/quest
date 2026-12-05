# [M] Replace quest run with quest test and split tests and setup tables

## Goal

Replace the `quest run` command with `quest test`, split `quest.toml`'s `[tasks.*]` table into `[tests.*]` (verifications cached by default) and `[setup.*]` (uncached artifact-producing prerequisites pulled in via `after`), move the `quest fmt` override out of `[tasks.fmt]` into `[fmt]`, and drop the unused `release` publish tier from `quest.toml`.

## Plan

Decided 2026-12-04 (maintainer, `/quest-plan`):

- ✅ Keep cross-repo diff selection and result caching in `quest` as a thin orchestrator (Cargo + JS/TS workspace graphs + generic cached verifications) (rejected: extracting a standalone public runner binary; adopting off-the-shelf `moon` + `cargo-rail`).
- ✅ Replace `quest run` with `quest test`, splitting `[tests.*]` (cached verifications) and `[setup.*]` (uncached prerequisites such as `web-assets`, `web-types`, `cache-types`, and `windows-install`) and dropping the unused `release` publish tier from `quest.toml` (rejected: keeping `quest run`; renaming to `quest ci run` or `quest task`; keeping both `quest test` and `quest run`; renaming to `[tests.*]` without `[setup.*]`).

Implementation notes:

- Pre-production: change `packages/core/src/core/manifest.ts`, `packages/cli/src/main.ts`, `packages/cli/src/run.ts` (renamed/updated to `test`), `packages/cli/src/fmt.ts`, `quest.toml`, `justfile`, `.github/workflows/`, `README.md`, and tests directly without shims or migrations.
- `[setup.*]` entries reject `tier`, `paths`, and `cache`: they are strictly uncached prerequisites that run only when a selected `[tests.*]` entry pulls them in through `after` (or via `--only`), and their declared `inputs` (less `exclude`) reach diff selection and cache digests only through their consumers. `[setup.*]` and `[tests.*]` share one unique name space so `after` references stay unambiguous.
- Move the `quest fmt` command override (`packages/cli/src/fmt.ts`, currently `[tasks.fmt]`) to a dedicated `[fmt]` table in `quest.toml` (`run`, `nix`, `os`, `environment`) so removing `[tasks.*]` preserves custom formatters cleanly without pretending a file-rewriting formatter is a verification or setup step.
- Keep `pr`, `gate`, `nightly`, and `release-gate` tiers (and align cleanly with [release-check-target.md](/quest/m0/ci/release-check-target.md)'s `weekly` tier and `release_gate = false` opt-out if landed first).

Tests: manifest parser and validator tests (reject `[tasks.*]`, reject `tier = "release"`, reject `tier`/`paths`/`cache` on `[setup.*]`, reject name collisions across `[tests.*]` and `[setup.*]`, validate `[fmt]`, verify `after` pulls `[setup.*]` prerequisites and includes their inputs in downstream selection and digests), `quest fmt` override tests, CLI `quest test` tests, and `just check` / `just test` running through `quest test` on this repository's migrated `quest.toml`.

## Related

- [Unified Nix-backed CI runner, flake helper, and shared workflows](/quest/m0/ci/README.md) - original `quest run` contract
- [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md) - remote cache client touching the same runner code
- [Unify release-check targets on stable](/quest/m0/ci/release-check-target.md) - also updates `manifest.ts` tiers
