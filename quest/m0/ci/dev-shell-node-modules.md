# [S] Provision node_modules automatically in the Nix devShell against bun.lock

## Goal

Update `flake.nix`'s development shell `shellHook` to provision or refresh `node_modules` automatically whenever it is missing or out of sync with `bun.lock`, so fresh worktrees (T3 Code, `quest worktree`, or manual `git worktree`) never fail cold-start `bun run --silent quest` calls on missing `commander`.

Non-goals: configuring a T3-only setup hook in `t3.json`, committing `node_modules` to git, changing downstream repositories' JS tooling, or altering the `mk-flake` `drvPath` invariance checks.

## Plan

Decided 2026-12-12 (maintainer): ✅ provision `node_modules` automatically in `flake.nix`'s devShell `shellHook` against `bun.lock` so every worktree benefits regardless of how it was created (rejected: a `t3.json`-only setup script; maintaining both `t3.json` and `shellHook`).

Across recent transcripts, 45 sessions hit missing `commander` on cold-start worktrees because `bun install --frozen-lockfile` only runs via `just install` and `flake.nix`'s devShell does not materialize workspace dependencies on entry.

Implementation notes:

- In `flake.nix`'s devShell `shellHook`, check a lightweight stamp file (e.g., `node_modules/.quest-bun-lock-sha256`) against the current `bun.lock` hash (and verify `node_modules/commander` exists) when `package.json` and `bun.lock` are present at the checkout root.
- When missing or stale, materialize `node_modules` deterministically without breaking offline/sandboxed shells: prefer linking/copying from `pkgs.questBunLock` (or running `bun install --frozen-lockfile --offline` falling back to `bun install --frozen-lockfile` when dev dependencies outside `questBunLock` are required), guarded by an atomic lock/rename or `flock` so concurrent shells entering the same worktree do not race each other.
- Keep the `shellHook` pure with respect to Nix store inputs so `nix flake check` (including the `mk-flake` `drvPath` invariance assertion in `flake.nix:238` and task-cache dev-shell digest stability) passes untouched.
- Fast path when the stamp matches: zero network calls, zero `bun install` invocations, <10 ms shell entry overhead.

Tests: shell-entry integration test (in a fresh temporary git worktree with no `node_modules`) verifying entering the dev shell provisions `node_modules` so `bun run --silent quest --version` succeeds immediately, a second shell entry skips reinstall when `bun.lock` is unchanged, concurrent shell entries do not corrupt `node_modules`, and `nix flake check` passes.

## Related

- [Share verified dev-shell derivation cache entries across repository worktrees](/quest/m0/ci/dev-shell-shared-worktree-key.md) - shared worktree dev-shell caching
