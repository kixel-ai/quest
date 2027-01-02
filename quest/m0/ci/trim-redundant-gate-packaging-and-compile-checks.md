# [S] Trim redundant packaging, binary compile, and cold Nix checks from main gate

## Goal

Once `kixel-ai/quest`'s `stable` `release-gate` queue is live ([quest-stable-release-cutover.md](/quest/m0/ci/quest-stable-release-cutover.md)), cut ~10–15h/wk of redundant local CPU burn (plus ~1–1.5h/wk on `Queue / Linux` and duplicate ClickHouse peak RAM) by narrowing `lifecycle-bin` (100 MB compile + duplicate lifecycle check), `package-cli`, and `package-server` (second ClickHouse sandbox boot) on `main`'s `gate` tier to packaging/asset/lock changes and removing duplicate `package-quest` from `gate`, while running full-source packaging and Nix checks on `stable`'s `release-gate` queue before any release ships.

Non-goals: weakening release verification (`stable`'s `release-gate` runs the full Linux Nix + packaging checks and `release.yml` continues to cross-compile and lifecycle-check all 5 targets before publishing) or dropping `lifecycle-js` / `quest-check` from `main`'s `gate`.

## Plan

Decided 2027-01-01 (maintainer, `/quest-run`): ✅ narrow all four once `stable`'s Linux `release-gate` queue is live: `lifecycle-bin`, `package-cli`, and `package-server` to packaging, asset, and lock paths on `main`, and `package-quest` to `release-gate` (rejected: keeping full-source `package-cli` and `package-server` on `main`).

7-day telemetry shows `just test` (704 runs, 20.8h wall, p90 333s) and `just gate` (399 runs, 27.7h CPU, 113 GiB peak RAM) re-running heavy packaging work on nearly every CLI/server source PR.

A task has one `paths` list for every tier, and it drives both selection and the cache key. Narrowing it alone would also skip, or replay a stale pass of, the full check on `stable`. So give the full-source checks their own `release-gate` tasks with complete `paths`, beside the narrowed `gate` ones:

1. **`lifecycle-bin` (`quest.toml`):** compiles a >100 MB standalone binary via `bun build --compile` and re-runs `lifecycle-check.sh` (already run by `lifecycle-js`) on every `packages/{cli,core,github,protocol}/src/` edit. Keep it in `tier = "gate"` only for compile/packaging/lock inputs (`scripts/release/compile.ts`, `scripts/release/lifecycle-check.*`, `packages/cli/bunfig.toml`, `packages/cli/package.json`, `package.json`, `bun.lock`) and run full-source checks on `tier = "release-gate"` (`stable`) plus `release.yml`.
2. **`package-quest` (`quest.toml`):** runs a cold `nix build --no-eval-cache .#checks.<sys>.quest` on every `quest/` or CLI edit solely to re-run `quest check`, which `quest-check` already ran in 0.5s. Move `[tests.package-quest]` from `tier = "gate"` to `tier = "release-gate"` (keeping `checks.<sys>.quest` evaluated in `nix flake check --no-build` via `package-mk-flake`).
3. **`package-cli` and `package-server` (`quest.toml`):** every source edit currently triggers cold `nix build --no-eval-cache` sandbox rebuilds (re-bundling `quest` + `quest-land`, and on Linux booting a second 8 GiB-capped ClickHouse server inside a Nix sandbox for `package-server`). Instead:
   - Narrow `package-cli` and `package-server` in `tier = "gate"` to packaging, dependency, asset, dashboard, and migration inputs (`nix/`, `flake.nix`, `flake.lock`, `package.json`, `bun.lock`, `tsconfig.json`, `mise.toml`, `packages/*/package.json`, `packages/cli/assets/`, `packages/server/assets/`, `packages/server/dashboards/`, `packages/server/migrations/`, `design/`, `packages/cli/bunfig.toml`, `packages/server/tsconfig.json`, `test/fixtures/lock/`, and anything else `nix/` reads), while running full-source `package-cli` and `package-server` on `stable`'s `release-gate` queue (Linux self-hosted runner).
   - Consolidate `nix/` checks that fire together into a single `nix build` invocation (or avoid `--no-eval-cache` when only one Nix task runs) so Nix evaluates the flake once instead of 4× cold.
4. **Verification:** `just gate` passes on a simulated source-only PR without running `lifecycle-bin`, `package-cli`, `package-server`, or `package-quest`, while the same source-only edit misses the cache and runs each full-source task on `release-gate`; a simulated `nix/` or `scripts/release/compile.ts` edit still triggers the corresponding packaging check; `quest test --tier release-gate --all --json --os linux` includes full `lifecycle-bin`, `package-cli`, `package-quest`, and `package-server` coverage.

## Required

- [Cut kixel-ai/quest releases over to main -> stable promotion](/quest/m0/ci/quest-stable-release-cutover.md) - `stable`'s Linux `release-gate` queue must be live before full-source Nix and binary checks leave `main`'s `gate`

## Related

- [Uniform main/stable promotion, release-gate queue, and back-sync contract](/quest/m0/ci/release-check-target.md) - establishes `main` as the fast dev gate and `stable` as the full `release-gate`
