# [S] Trim redundant packaging, binary compile, and cold Nix checks from main gate

## Goal

Once `kixel-ai/quest`'s `stable` `release-gate` queue is live ([quest-stable-release-cutover.md](/quest/m0/ci/quest-stable-release-cutover.md)), cut ~10–15h/wk of redundant local CPU burn (plus ~1–1.5h/wk on `Queue / Linux` and duplicate ClickHouse peak RAM) by narrowing `lifecycle-bin` (100 MB compile + duplicate lifecycle check), `package-cli`, and `package-server` (second ClickHouse sandbox boot) on `main`'s `gate` tier to packaging/asset/lock changes and removing duplicate `package-quest` from `gate`, while running full-source packaging and Nix checks on `stable`'s `release-gate` queue before any release ships.

Non-goals: weakening release verification (`stable`'s `release-gate` runs the full Linux Nix + packaging checks and `release.yml` continues to cross-compile and lifecycle-check all 5 targets before publishing) or dropping `lifecycle-js` / `quest-check` from `main`'s `gate`.

## Plan

7-day telemetry shows `just test` (704 runs, 20.8h wall, p90 333s) and `just gate` (399 runs, 27.7h CPU, 113 GiB peak RAM) re-running heavy packaging work on nearly every CLI/server source PR:

1. **`lifecycle-bin` (`quest.toml`):** compiles a >100 MB standalone binary via `bun build --compile` and re-runs `lifecycle-check.sh` (already run by `lifecycle-js`) on every `packages/{cli,core,github,protocol}/src/` edit. Keep it in `tier = "gate"` only for compile/packaging/lock inputs (`scripts/release/compile.ts`, `scripts/release/lifecycle-check.*`, `packages/cli/bunfig.toml`, `package.json`, `bun.lock`) and run full-source checks on `tier = "release-gate"` (`stable`) plus `release.yml`.
2. **`package-quest` (`quest.toml`):** runs a cold `nix build --no-eval-cache .#checks.<sys>.quest` on every `quest/` or CLI edit solely to re-run `quest check`, which `quest-check` already ran in 0.5s. Move `[tests.package-quest]` from `tier = "gate"` to `tier = "release-gate"` (keeping `checks.<sys>.quest` evaluated in `nix flake check --no-build` via `package-mk-flake`).
3. **`package-cli` and `package-server` (`quest.toml`):** every source edit currently triggers cold `nix build --no-eval-cache` sandbox rebuilds (re-bundling `quest` + `quest-land`, and on Linux booting a second 8 GiB-capped ClickHouse server inside a Nix sandbox for `package-server`). Once the maintainer picks the option below:
   - Narrow `package-cli` and `package-server` in `tier = "gate"` to packaging, dependency, asset, dashboard, and migration inputs (`nix/`, `flake.nix`, `flake.lock`, `package.json`, `bun.lock`, `tsconfig.json`, `mise.toml`, `packages/*/package.json`, `packages/cli/assets/`, `packages/server/assets/`, `packages/server/dashboards/`, `packages/server/migrations/`, `design/`), while running full-source `package-cli` and `package-server` on `stable`'s `release-gate` queue (Linux self-hosted runner).
   - Consolidate `nix/` checks that fire together into a single `nix build` invocation (or avoid `--no-eval-cache` when only one Nix task runs) so Nix evaluates the flake once instead of 4× cold.
4. **Verification:** `just gate` passes on a simulated source-only PR without running `lifecycle-bin` or `package-quest`; a simulated `nix/` or `scripts/release/compile.ts` edit still triggers the corresponding packaging check; `quest test --tier release-gate --all --json --os linux` includes full `lifecycle-bin`, `package-cli`, `package-quest`, and `package-server` coverage.

## Required

- [Cut kixel-ai/quest releases over to main -> stable promotion](/quest/m0/ci/quest-stable-release-cutover.md) - `stable`'s Linux `release-gate` queue must be live before full-source Nix and binary checks leave `main`'s `gate`

## Waiting

- Maintainer: Once `stable`'s Linux `release-gate` queue is live, how far should `main`'s `gate` tier narrow packaging/Nix checks?
  - Narrow all four (`lifecycle-bin`, `package-cli`, `package-server` to packaging/asset/lock paths on `main` + full checks on `stable` `release-gate`; move `package-quest` to `release-gate`) (Recommended) - saves ~10–15h CPU/wk and eliminates duplicate ClickHouse sandbox boots on source-only PRs while still catching broken packaging edits on `main` and full source regressions on `stable` before release
  - Narrow only `lifecycle-bin` and move `package-quest` to `release-gate`, keeping full-source `package-cli` and `package-server` on `main` - catches Nix `allowedReferences`/sandbox packaging regressions per PR at the cost of keeping cold Nix evals and sandbox ClickHouse boots on every source PR

## Related

- [Uniform main/stable promotion, release-gate queue, and back-sync contract](/quest/m0/ci/release-check-target.md) - establishes `main` as the fast dev gate and `stable` as the full `release-gate`
