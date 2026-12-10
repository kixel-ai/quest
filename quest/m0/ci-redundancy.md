# [M] Eliminate redundant Nix builds, cache pushes, and dev-shell env captures in quest CI

## Goal

Eliminate three concrete sources of redundant CI and local test overhead in `kixel-ai/quest`:
1. Stop `.github/workflows/queue-build.yml` from compiling `.#quest` three separate times per merge-queue build (`Build quest from the base`, `[tests.package]` in `quest.toml`, and `nix flake check`).
2. Stop `.github/workflows/nix-cache.yml` from running `quest cache push` twice plus a full fresh-store `nix copy` re-download on every single `main` push.
3. Eliminate per-invocation `nix develop --command env -0` subprocess overhead (`shellEnvironment()` in `packages/cli/src/task-cache.ts:321`) in `quest test` when the dev shell derivation and carried environment are already cached.

Non-goals: removing coverage of the Nix package build, flake checks, or Nix binary cache publication; weakening cache digest soundness; or changing downstream repositories' `release-checks-speed.md` runner assignments.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` CI velocity overhaul):

- ✅ **Velocity is #1 priority:** eliminate redundant builds, duplicate cache-push verifications, and repeated dev-shell env captures in `m0`.

Implementation design:

1. **Build `.#quest` at most once per candidate in `.github/workflows/queue-build.yml` and `quest.toml`:**
   - Today `queue-build.yml` runs three `.#quest` builds on every merge-queue job:
     1. `nix build --out-link "$RUNNER_TEMP/quest-base" .#quest` at `base` (lines 94-95);
     2. `[tests.package]` (`nix build --no-link --print-build-logs .#quest`, `quest.toml:134-139`) inside `just gate`;
     3. `nix flake check` (line 126), which evaluates and builds `checks.<system>.package = quest` plus `checks.<system>.quest`, `server`, `bun-version`, and `mk-flake` (`flake.nix:143-290`).
   - Avoid rebuilding `base` unnecessarily on the persistent self-hosted runner (for example, resolve/reuse the base store path when unchanged on the host store, or check out `base` into a clean worktree/store lookup without clobbering `$GITHUB_WORKSPACE` twice) and remove the duplicate candidate `.#quest` compilation between `[tests.package]` and `nix flake check`: either run the full Nix flake checks once in a single cached/scoped gate step (or have `queue-build.yml` pass `--only` / skip duplicating `[tests.package]` before `nix flake check`, while keeping local `just gate` validating `.#quest`).
   - Measure before/after `queue-build.yml` wall time on a typical `packages/cli` PR.
2. **Stop double-pushing and full fresh-store copying on every `main` push in `.github/workflows/nix-cache.yml`:**
   - Today every push to `main` runs `quest cache push` twice (lines 35 and 41) and executes `nix copy --from https://nix.kixel.quest --to "$RUNNER_TEMP/fresh"` over the entire dev-shell closure (lines 48-53), repeating network verification and B2/Cloudflare refresh traffic on every merge even when neither the flake nor the cache publisher changed.
   - Keep `nix-cache.yml`'s `push` to `main` path running a single `quest cache push` (fast publish + TTL refresh).
   - Gate the second idempotency `quest cache push` check and the full fresh-store `nix copy` substitution smoke test so they run only on `workflow_dispatch`, scheduled/nightly verification, or when `flake.nix`, `flake.lock`, `nix/`, `packages/cli/src/cache-push.ts`, or `packages/cache/` changed since the previous commit, keeping full coverage of cache-publisher regressions without taxing every routine `main` merge.
3. **Cache captured dev-shell environment in `quest test` (`packages/cli/src/task-cache.ts`, `packages/cli/src/test.ts`):**
   - Today `packages/cli/src/test.ts:615-616` unconditionally calls `shellEnvironment(nix, top, carried)` (`nix develop <top> --command sh -c "printf '\\0quest-env\\0' && exec env -0"`) on every cached `quest test` invocation, paying Nix evaluation + shellHook startup latency even on warm all-hit runs.
   - Persist the captured environment in the user's cache directory (e.g. `$XDG_CACHE_HOME/quest/dev-shell-env/`), keyed by `drvPath`, canonical `top` path, and SHA-256 of the sorted `carried` environment entries, with a strict schema version and permission check matching `taskCache()`.
   - Re-apply `MBX_CARGO_SHIM_DIR` onto `PATH` after reading the cache (never baking transient shim paths into the cached entry), bypass the env cache on `--no-cache`, and verify `devShell()` + `shellHook` safety: invalidate whenever `drvPath` changes (which already changes on any `flake.nix`/`flake.lock`/`nix/` change affecting the shell), and allow opting out via manifest/env if a repository's custom `shellHook` reads untracked local files outside `drvPath`.
4. **Verification:**
   - Measure before/after timings with rerunnable commands/scripts and record in PR `## Validation`:
     - `devShellCaptureMs` in `quest test` on warm repeat runs;
     - `queue-build.yml` total Nix build time;
     - `nix-cache.yml` wall time on a non-flake `main` push.
   - Add unit tests in `test/task-cache.test.ts` / `test/test.test.ts` covering dev-shell env cache hit, invalidation on `drvPath` change, invalidation on `carried` env change, `MBX_CARGO_SHIM_DIR` re-application, corrupt entry recovery, and `--no-cache` bypass.
   - Run `just check`, `just test`, and `actionlint` / `zizmor --offline .github`.

## Related

- [Release checks in about 20 minutes on our runners](/quest/m0/ci/release-checks-speed.md) - covers `stable` release-check placement and runner targets
- [Allow shared same-host quest test task cache across local agents and CI runners](/quest/m0/task-cache-same-host.md) - pairs zero-overhead warm startup with same-host agent+CI pass reuse
