# [M] Eliminate quest test, gate, and mkFlake per-run CPU overhead

## Goal

Eliminate the repeated subprocess spawns, redundant full-repo scans, O(N²) parsing, worktree cache misses, and forced multi-system Nix evaluations inside `quest test`, `quest gate`, and `nix/mk-flake.nix` so running `quest test` or `quest gate` adds negligible overhead (~tens of milliseconds) on both local workstations and merge-queue runners.

Non-goals: replacing `quest gate`'s admission policy (owned by [Replace quest gate heuristics with a finish-first slot pool](/quest/m1/gate-slot-pool.md)), introducing a persistent host daemon (owned by [Persistent host daemon](/quest/m1/daemon/README.md)), or changing `@kixel-ai/quest-core`'s task digest formula in ways that break existing local/remote cache keys.

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit):

- ✅ Fix all verified per-run CPU multipliers in `quest` before onboarding `moq-dev/moq.pro` and `moq-dev/moq` onto `quest.toml` + tailnet task cache so downstream repos inherit low overhead on day one (rejected: deferring engine fixes until `quest daemon` lands).

Concrete bottlenecks to fix and measure before/after:

1. **Per-gate subprocess storm (`packages/cli/src/gate.ts`, `packages/cli/src/supervise.ts`, `packages/cli/src/host-runs.ts`):**
   - Replace `accountHome()`'s nested Bun VM spawn (`process.execPath -e ...` on every outermost Linux/macOS `quest gate` invocation) with direct Unix passwd lookup (`/etc/passwd` read or `os.userInfo()` without spawning a child VM).
   - Cache `systemdScopes.check()` per process, reuse the exact cgroup path already received from `contain()` instead of spawning `systemctl --user show --property=ControlGroup` in `scopeGroup()`, and avoid repeated `systemctl` queries in `showSlice()` / `stopBound()`.
   - Coordinate cleanly with [Replace quest gate heuristics with a finish-first slot pool](/quest/m1/gate-slot-pool.md) if it lands first.
2. **Worktree-proof dev-shell env cache & eager eval removal (`packages/cli/src/task-cache.ts`, `packages/cli/src/test.ts`):**
   - Remove `canonicalTop` and caller `PATH` from `devShellEnvKey()` so git worktrees and `land-watch-fix` temporary checkouts share one warm dev-shell env capture keyed on the dev shell's `drvPath` (applying `QUEST_DEV_SHELL=$top` and checkout-relative `PATH` entries dynamically at exec time).
   - Avoid spawning `mbx setup --status` twice on cache miss or running `nix develop` twice when hooks export sensitive/ephemeral env vars.
   - Reuse the already-captured dev-shell environment for uncached Nix tasks (`cache = false`) instead of spawning a fresh `nix develop <top> --command ...` per task.
   - Skip eager `inDevShell()` (`nix derivation show`), `cargo metadata`, and `jsWorkspace()` work when selected tasks don't need them or are 100% cache hits.
3. **Single-scan tree hashing, O(N) `bun.lock` parsing, and precompiled globs (`packages/cli/src/test.ts`, `packages/cli/src/task-cache.ts`, `packages/cli/src/js-workspace.ts`, `packages/core/src/core/risk.ts`, `packages/cli/src/disk-cache.ts`):**
   - Compute `treeFiles(top)` once at startup; on passing task completion, verify only the paths that unit actually reads (via `lstat` + content check on dirty entries) instead of re-spawning 5+ synchronous `git` processes (`ls-files`, `check-attr`, `diff-files`, `hash-object`) and re-running `jsWorkspace()` after every single passing task.
   - Replace the O(N²) `text.slice(at + 1)` comma loop in `parseBunLock()` (`js-workspace.ts`) with a linear scanner, and cache parsed `cargoConfigs()` and root `Cargo.toml` once per `quest test` invocation.
   - Precompile glob `RegExp`s in `packages/core/src/core/risk.ts` instead of constructing a new `RegExp` on every `(unit, file, pattern)` check.
   - Await cache lookups concurrently in `test.ts`, and guard `diskCache.set()` against racing parallel full-directory `readdir`/`stat` scans when multiple tasks publish simultaneously.
4. **Nix evaluation & rebuild multipliers (`nix/mk-flake.nix`, `nix/lock.nix`, `nix/package.nix`, `nix/server.nix`, `flake.nix`):**
   - Fix `nix/mk-flake.nix` so single-system evaluation (`nix path-info --derivation .#devShells.<system>.default`) no longer forces `import nixpkgs` and `perSystem` across all 3 systems just to compute attribute names; reuse `nixpkgs.legacyPackages.${system}` when no overlays are passed.
   - Extract a cached `node_modules` derivation in `nix/lock.nix` instead of emitting serial `tar -xzf` loops inside `configurePhase` on every rebuild.
   - Decouple `nix/package.nix`'s bundle derivation from git `rev` (or inject version metadata in a thin wrapper) so commits outside CLI/core don't invalidate `packages.quest` and `checks.quest`.
   - Narrow `nix/server.nix`'s source fileset so unrelated CLI/asset edits don't rebuild `server` and boot live ClickHouse in `nix/server-check.nix`.

Verification: measure before/after CPU time and wall time of `just gate --all`, a warm cached `quest test --tier gate`, and `nix path-info --derivation .#devShells.x86_64-linux.default`, and cover worktree env-cache sharing, linear `parseBunLock`, and concurrent `diskCache.set` in unit tests.
