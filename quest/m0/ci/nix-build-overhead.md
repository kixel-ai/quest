# [M] Cache Nix node_modules, decouple package rev, and narrow server fileset

## Goal

Eliminate redundant Nix rebuilds in `kixel-ai/quest` by extracting a cached `node_modules` derivation in `nix/lock.nix` (sharing parsed `bun.lock` once per `pkgs` evaluation), decoupling `nix/package.nix`'s Bun bundle derivation from git `rev`, and narrowing `nix/server.nix`'s source fileset so unrelated CLI/asset edits do not rebuild `server` and boot live ClickHouse in `nix/server-check.nix`.

Non-goals: weakening `checks.quest` (which intentionally evaluates `${self}` to validate the full repository quest tree), altering `quest.lib.mkFlake`'s output schema, or dropping `quest.lib.mkFlake`'s overlay support for Rust or Bun.

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit + PR #1790 review fixes):

- ✅ Focus this quest strictly on the three verified redundant Nix rebuilds (`nix/lock.nix` serial tarball unpack, `nix/package.nix` git `rev` invalidation, and `nix/server.nix` over-broad fileset), dropping the unverified `mkFlake` multi-system `attrNames` premise (rejected: bundling Nix packaging work with `gate` or `test` CLI fixes).

Concrete fixes (`nix/lock.nix`, `nix/package.nix`, `nix/server.nix`, `flake.nix`):

1. **Cached `node_modules` derivation in `nix/lock.nix`:**
   - Build the unpacked npm tree as a dedicated derivation keyed solely on `bun.lock` + `package.json` manifests instead of emitting serial `tar -xzf` commands into `configurePhase` of `nix/package.nix` and `nix/server.nix` on every source edit.
   - Share parsed `bun.lock` data once per `pkgs` evaluation instead of re-running pure-Nix regex/JSON stripping independently in `package.nix`, `server.nix`, and `flake.nix`.
2. **Decouple `nix/package.nix` bundle from git `rev` and narrow `nix/server.nix` fileset:**
   - Keep `nix/package.nix`'s Bun bundle derivation independent of git `rev` (injecting the commit `rev` in a thin wrapper or version metadata file when `rev` is provided) so commits outside CLI/core reuse the cached bundle derivation. (`checks.quest` continues to inspect `${self}` as designed.)
   - Narrow `nix/server.nix`'s source fileset from all of `packages/cli/src` and `assets/` down to only the files `packages/server` actually imports/serves so unrelated CLI or skill-prose edits do not rebuild `server` and re-run `nix/server-check.nix`'s live ClickHouse boot.
3. **Verification:**
   - Verify `nix flake check` passes, an edit outside CLI/core reuses the bundle derivation, an edit to an unrelated CLI file does not change `packages.server.drvPath`, and record before/after rebuild wall and CPU time in PR `## Validation`.
