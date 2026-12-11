# [M] Eliminate multi-system mkFlake evaluation and redundant Nix rebuilds

## Goal

Stop `quest.lib.mkFlake` from forcing `nixpkgs` and `perSystem` evaluation across all three platforms on single-system queries, cache unpacked npm dependencies as their own derivation in `nix/lock.nix`, decouple `nix/package.nix`'s bundle derivation from git `rev`, and narrow `nix/server.nix`'s source fileset so unrelated CLI/asset edits do not rebuild `server` and boot live ClickHouse in `nix/server-check.nix`.

Non-goals: weakening `checks.quest` (which intentionally evaluates `${self}` to validate the full repository quest tree) or dropping `quest.lib.mkFlake`'s overlay support for Rust or Bun.

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit + PR #1790 review split):

- ✅ Split Nix evaluation and packaging fixes into their own `[M]` quest so they unblock `per-task-shells.md` cleanly without blocking `partial-batch-and-phases.md` or `gate-overhead.md`.

Concrete fixes (`nix/mk-flake.nix`, `nix/lock.nix`, `nix/package.nix`, `nix/server.nix`, `flake.nix`):

1. **Lazy per-system output layout in `nix/mk-flake.nix`:**
   - Today `mk-flake.nix:245` computes `names = lib.unique (lib.concatMap lib.attrNames (lib.attrValues bySystem))`, forcing `import nixpkgs` and `perSystem` for all 3 systems (`x86_64-linux`, `aarch64-linux`, `aarch64-darwin`) on every single-system evaluation such as `nix path-info --derivation .#devShells.x86_64-linux.default`.
   - Declare the known top-level per-system output attribute names lazily (preserving exact flake schema and `perSystem` outputs) so evaluating one system never forces `nixpkgs` for the other two.
2. **Cached `node_modules` derivation in `nix/lock.nix`:**
   - Build the unpacked npm tree as a dedicated derivation keyed solely on `bun.lock` + `package.json` manifests instead of emitting serial `tar -xzf` commands into `configurePhase` of `nix/package.nix` and `nix/server.nix` on every source edit.
   - Share parsed `bun.lock` data once per `pkgs` evaluation instead of re-running pure-Nix regex/JSON stripping independently in `package.nix`, `server.nix`, and `flake.nix`.
3. **Decouple `nix/package.nix` bundle from git `rev` and narrow `nix/server.nix` fileset:**
   - Keep `nix/package.nix`'s Bun bundle derivation independent of git `rev` (injecting the commit `rev` in a thin wrapper or version metadata file when `rev` is provided) so commits outside CLI/core reuse the cached bundle derivation. (`checks.quest` continues to inspect `${self}` as designed.)
   - Narrow `nix/server.nix`'s source fileset from all of `packages/cli/src` and `assets/` down to only the files `packages/server` actually imports/serves so unrelated CLI or skill-prose edits do not rebuild `server` and re-run `nix/server-check.nix`'s live ClickHouse boot.
4. **Verification:**
   - Measure before/after `nix path-info --derivation .#devShells.x86_64-linux.default` evaluation CPU/wall time (confirming single-system eval), verify `checks.mk-flake` passes, verify an edit outside CLI/core reuses the bundle drv, and verify an edit to an unrelated CLI file does not change `packages.server.drvPath`.
