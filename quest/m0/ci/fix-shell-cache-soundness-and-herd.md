# [S] Fix dev-shell cache soundness holes and shellTurn thundering herd

## Goal

Close the verified false-hit, cross-checkout poisoning, and thundering-herd bugs in `packages/cli/src/ci/shell-cache.ts` (`keys.shared` omitting `PATH`, cross-checkout `{ kind: "live" }` poisoning, external flake input negative-probe hole, missing Nix config env vars, and `shellTurn()` releasing the lock on crash reclamation).

Non-goals: splitting `shell-cache.ts` into separate derivation/delta modules (tracked in `/quest/m1/cli-redesign/split-ci-test-and-manifest-monoliths.md`), or modifying `quest test` task hashing (`/quest/m0/ci/fix-task-and-workspace-cache-soundness.md`).

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ isolate `shell-cache.ts` fixes into their own `[S]` quest so dev-shell caching and lock reclamation can land and be reverted independently of `quest test` workspace hashing (rejected: bundling `shell-cache.ts` into a large multi-subsystem task-cache PR).

- **Fix `cachedShellDelta` (`packages/cli/src/ci/shell-cache.ts:747-761,887-928`):**
  - Stop dropping `PATH` from `keys.shared` when `shellHook` depends on `PATH` (preventing false hits and repeated `mbx` vs non-`mbx` cache thrashing).
  - Scope `{ kind: "live" }` fallbacks (`shell-cache.ts:915-918`) per checkout instead of writing them under `keys.shared` so one checkout's sensitive/ephemeral `.env` export cannot permanently disable delta caching for all checkouts of that derivation.
- **Fix `cachedDevShell` (`packages/cli/src/ci/shell-cache.ts:286-308,336-412`):**
  - Key or bypass `cachedDevShell` on `XDG_CONFIG_HOME`, `HOME`, `NIX_CONF_DIR`, and `NIX_STORE` (`shell-cache.ts:340-365`) alongside `NIX_CONFIG`/`NIX_USER_CONF_FILES`/`NIX_REMOTE`.
  - Fail closed when external flake inputs perform `builtins.pathExists` probes (`customProbe` at `shell-cache.ts:286-308,370-405`) so adding a previously absent file probed by an external input never replays a stale `.drv`.
- **Fix `shellTurn()` thundering herd (`packages/cli/src/ci/shell-cache.ts:102-135`):**
  - When a waiter reclaims a dead or unpopulated lock, keep holding the lock while populating the cache instead of releasing immediately on `waited === true` and letting N waiting agents run parallel `nix develop` evaluations.
- **Proof & verification:**
  - Add regression tests in `packages/cli/test/` covering `PATH`-sensitive `shellHook` / `mbx` toggles, per-checkout `live` isolation, `NIX_CONF_DIR`/`XDG_CONFIG_HOME` invalidation, and `shellTurn()` crash-reclamation serialization.
  - Run `just gate`.
