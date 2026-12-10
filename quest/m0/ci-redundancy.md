# [M] Eliminate redundant Nix evaluation, cache-push work, and dev-shell env captures in quest CI

## Goal

Measure and eliminate three concrete sources of redundant CI and local test overhead in `kixel-ai/quest`:
1. Measure Nix evaluation vs realization overhead across `.github/workflows/queue-build.yml` (`Build quest from the base`, `[tests.package]` in `quest.toml`, and `nix flake check`) and eliminate duplicate candidate evaluation/work without weakening the base validator.
2. Eliminate redundant double-push + full fresh-store `nix copy` traffic on routine `main` pushes in `.github/workflows/nix-cache.yml` without relying on unsound `HEAD^..HEAD` diffing under concurrency cancellation.
3. Eliminate per-invocation `nix develop --command env -0` subprocess overhead (`shellEnvironment()` in `packages/cli/src/task-cache.ts:321`) in `quest test` by caching only the sanitized, non-secret dev-shell environment delta on disk and merging live carried credentials at runtime.

Non-goals: removing the base `.#quest` validator in `queue-build.yml`, removing Nix package/flake check coverage, weakening cache digest soundness, persisting any secrets (`GH_TOKEN`, `GITHUB_TOKEN`, `AWS_*`, `SSH_AUTH_SOCK`) to disk, or changing downstream repositories' `release-checks-speed.md` runner assignments.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` CI velocity overhaul, refined after Round 1 review):

- ✅ **Velocity is #1 priority:** measure and eliminate redundant Nix evaluation, duplicate cache-push verifications, and repeated dev-shell env captures in `m0`.
- ✅ **Measure first, keep security and soundness invariants:** retain `queue-build.yml`'s base validator intact and measure eval vs realization separately before trimming duplicate candidate checks; fix `nix-cache.yml` without unsound `HEAD^..HEAD` diffing under concurrency replacement; and strip all carried secrets and session-ephemeral variables from the `shellEnvironment` cache so only the non-secret shell delta is persisted and separate sessions/CI jobs actually hit.

Implementation design:

1. **Measure Nix eval vs realization in `.github/workflows/queue-build.yml` and `quest.toml` before removing duplicate candidate work:**
   - Today `queue-build.yml` runs three Nix invocations touching `.#quest` on every merge-queue job:
     1. `nix build --out-link "$RUNNER_TEMP/quest-base" .#quest` at `base` (lines 94-95, the security validator the candidate PR cannot weaken, usually already realized in the persistent runner's Nix store because the queue fast-forwards `main` to the prior candidate);
     2. `[tests.package]` (`nix build --no-link --print-build-logs .#quest`, `quest.toml:134-139`) inside `just gate`;
     3. `nix flake check` (line 126), whose `checks.<system>.package = quest` (`flake.nix:144`) targets the exact same candidate derivation as `[tests.package]`, so Nix reuses the realized store path while still paying duplicate evaluation + check-step overhead.
   - First measure evaluation time vs realization time for all three steps on a persistent runner (with rerunnable timing commands recorded in PR `## Validation`).
   - Retain the base `.#quest` validator intact (at most avoiding unnecessary `$GITHUB_WORKSPACE` double-checkout churn if measured to matter). Remove duplicate candidate evaluation between `[tests.package]` and `nix flake check` (e.g. skip duplicating `[tests.package]` inside `queue-build.yml` when `nix flake check` runs immediately after, while keeping local `just gate` validating `.#quest`) only if measured wall-time savings justify the change.
2. **Make `.github/workflows/nix-cache.yml` avoid redundant runner/B2 verification traffic soundly without `HEAD^..HEAD` diffing:**
   - Note that `nix-cache.yml` runs on GitHub-hosted runners and nothing waits on it (`.github/workflows/nix-cache.yml:4`), so this saves GitHub runner minutes and B2/Cloudflare egress rather than PR wait time.
   - Because `concurrency` keeps only the newest pending run (`nix-cache.yml:12-16`), gating verification on `git diff HEAD^..HEAD` is unsound (a replaced push's `flake.lock` change would be missed by a later docs-only push). Never use `HEAD^..HEAD` diffing.
   - Keep every `push` to `main` running the single `quest cache push` (fast publish + 7-day TTL refresh).
   - Run the heavy verification steps (second idempotency `quest cache push` check + full fresh-store `nix copy --from https://nix.kixel.quest --to "$RUNNER_TEMP/fresh"`) on:
     - `workflow_dispatch`;
     - a scheduled daily verification trigger (`schedule`, catching any `cache-push.ts` / `packages/cache/` or cache-server regression); and
     - any `push` to `main` where the first `quest cache push` actually uploaded > 0 new paths (observable directly from `quest cache push`'s output, which remains sound under concurrency replacement because any replaced push's new closure paths still get uploaded by the surviving run).
3. **Cache only the non-secret dev-shell environment delta in `quest test` (`packages/cli/src/task-cache.ts`, `packages/cli/src/test.ts`):**
   - Today `packages/cli/src/test.ts:613-616` passes all `CARRIED_VARIABLES` and `CARRIED_PREFIXES` (`packages/cli/src/test.ts:394-438`, which include live secrets `GH_TOKEN`, `GITHUB_TOKEN`, `AWS_*`, `SSH_AUTH_SOCK`, and per-session IDs `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`) into `shellEnvironment(nix, top, carried)` on every invocation. Caching that raw output or keying on those variables would both write live secrets to disk and miss on every new agent session or CI job.
   - Instead, split carried variables into:
     - **Secret / session-ephemeral carried variables** (excluded from the capture subprocess, cache key, and cached file: `GH_TOKEN`, `GITHUB_TOKEN`, `AWS_*`, `SSH_AUTH_SOCK`, `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `MBX_CARGO_SHIM_DIR`, and any other token/session vars); and
     - **Stable non-secret shell inputs** (minimal environment needed for `nix develop` + `shellHook` to run cleanly, e.g. canonical `HOME`, `USER`, `TMPDIR`, baseline `PATH`, OS/arch).
   - Run `nix develop <top>` with the sanitized non-secret base environment, extract ONLY the non-secret environment delta produced by the dev shell (variables added/modified by the shell relative to the sanitized base, explicitly filtering out any secret/session variable names before persisting), and store that delta in `$XDG_CACHE_HOME/quest/dev-shell-env/` (strict single-UID `0o700` dir / `0o600` files matching `taskCache()`) keyed by `(schemaVersion, drvPath, canonicalTop, stableNonSecretHash)`.
   - On cache hit (and miss), construct the runtime task environment by merging the live carried environment from `io.env` (supplying live `GH_TOKEN`, `AWS_*`, `SSH_AUTH_SOCK`, session IDs, and re-applying `MBX_CARGO_SHIM_DIR` to `PATH`) with the cached non-secret shell delta and the caller's `KEYED_VARIABLES`.
   - Bypass the env cache on `--no-cache`, invalidate automatically whenever `drvPath` changes, allow opting out via manifest/env if a repository's custom `shellHook` reads untracked local files outside `drvPath`, and reconcile the fresh-capture comment at `packages/cli/src/test.ts:609-612` with the digest soundness guarantee.
4. **Verification:**
   - Measure before/after timings with rerunnable commands/scripts and record in PR `## Validation`:
     - `devShellCaptureMs` in `quest test` on warm repeat runs across separate sessions/rotating `GH_TOKEN`;
     - `queue-build.yml` evaluation vs realization time for base `.#quest`, `[tests.package]`, and `nix flake check`;
     - `nix-cache.yml` wall time on a zero-upload `main` push vs an upload-bearing push.
   - Add unit tests in `test/task-cache.test.ts` / `test/test.test.ts` covering: dev-shell delta cache hit across different `GH_TOKEN`/`AWS_*`/`CLAUDE_CODE_SESSION_ID`/`CODEX_THREAD_ID` values; persisted cache file containing zero secret/token values; live credentials and `MBX_CARGO_SHIM_DIR` merged at runtime; invalidation on `drvPath` change; corrupt entry recovery; and `--no-cache` bypass.
   - Run `just check`, `just test`, and `actionlint` / `zizmor --offline .github`.

## Related

- [Release checks in about 20 minutes on our runners](/quest/m0/ci/release-checks-speed.md) - covers `stable` release-check placement and runner targets
- [Support fast tailnet and loopback HTTP backend for quest test remote task cache](/quest/m0/task-cache-tailnet.md) - pairs zero-overhead warm startup with fast loopback/tailnet pass reuse
