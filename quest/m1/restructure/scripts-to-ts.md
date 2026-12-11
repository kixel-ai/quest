# [M] Consolidate scripts/ onto TypeScript and bun test

## Goal

Organize `scripts/` into focused subdirectories (`scripts/release/`, `scripts/bench/`), convert `scripts/release-plan.sh` and `scripts/*.mjs` helpers to TypeScript run by Bun, and migrate the four bash test harnesses (`scripts/*.test.sh`) to `bun test` (keeping only zero-dependency POSIX `installer.sh`, `install-check.ps1`, and non-Bun release-check scripts in shell/PowerShell), eliminating the separate `[tests.shell-tests]` test runner.

Non-goals: rewriting `scripts/installer.sh` or `scripts/install-check.ps1` out of POSIX `sh`/PowerShell (end users run them without Bun), or changing release archive formats and published filenames (`quest-installer.sh`, `SHA256SUMS`).

## Plan

Decided 2026-12-11 (maintainer, `/quest-plan`): ✅ consolidate `scripts/` onto Bun/TS + `bun test` while keeping zero-dependency shell/PowerShell installers tested from `bun test` (rejected: leaving `scripts/*.sh` and `scripts/*.test.sh` as-is).

- Reorganize `scripts/` into:
  - `scripts/release/`: `installer.sh`, `installer-release.ts` (replacing `.sh`), `install-check.ps1`, `install-check.sh`, `arch-check.sh`, `gate-check.sh`, `lifecycle-check.sh`, `release-plan.ts` (replacing `release-plan.sh`), `release-lock.ts`, `lifecycle-check.ts` (replacing `.mjs`), `windows-architecture.ts` (replacing `.mjs`), `executable.ts` (replacing `.mjs`).
  - `scripts/bench/`: `gate-bench.sh`, `nix-rebuild-bench.sh`, `phase-bench.sh`.
  - Keep `scripts/test.ts` at `scripts/test.ts` (until co-located package tests simplify or retire it).
- Replace `scripts/install-check.test.sh`, `scripts/installer.test.sh`, `scripts/release-plan.test.sh`, and `scripts/setup-mbx.test.sh` with `bun test` suites that exercise `release-plan.ts` directly and spawn real `/bin/sh` / `bash` (guarded with `test.skipIf(process.platform === "win32")`) for `installer.sh`, `install-check.sh`, and `.github/actions/setup-mbx/configure.sh`.
- Update all references in `package.json`, `tsconfig.json`, `quest.toml`, `justfile`, `.github/workflows/{release,platform,install-check}.yml`, `CONTRIBUTING.md`, and (if still present before `/quest/m1/delete-risk-classification.md`) `RISK.md` `## High` paths (`scripts/installer.sh`, `scripts/installer-release.sh`, `scripts/release-plan.sh`, `scripts/release-lock.ts` -> `scripts/release/...`).
- Remove `[tests.shell-tests]` from `quest.toml` once `bun test` covers all four suites, keeping `[tests.shellcheck]` covering remaining `*.sh` files under `scripts/` and `.github/actions/`.
- Verification: `just check`, `just test`, and `actionlint` / `shellcheck` pass.
