# [S] Expose mkShell helper and Bun pin check in quest.lib.mkFlake

## Goal

Remove the remaining friction that causes 11+ repositories (especially multi-shell flakes) to bypass `quest.lib.mkFlake` and inline their own `mbx setup --status` hook, `rust-overlay`, and `packageManager` Bun version assertions: pass `mkShell`, `rustToolchain`, and `treefmt` directly to `perSystem`, and automatically add a `checks.bun-version` check when TypeScript/Bun is enabled and `package.json` declares a `bun@` `packageManager`.

Non-goals: reading `package.json` during `devShells.*` evaluation (which would violate `packages/cli/src/ci/task-cache.ts`'s invariant that `package.json` edits must not invalidate Nix shell derivations), or migrating downstream `flake.nix` files in this PR (tracked in downstream rollout issues).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` after cross-repo audit and brainstorm): ✅ extend `quest.lib.mkFlake` with `mkShell` (+ `rustToolchain` and `treefmt`) and an automatic `checks.bun-version` check when `ts.bun` is enabled (rejected: leaving `mkFlake` unchanged for multi-shell flakes).

Implementation:

- **Direct `perSystem` helpers (`nix/mk-flake.nix`, `flake.nix`, `test/fixtures/mk-flake/`)**:
  - Define `mkShell = args: pkgs.mkShell (args // { shellHook = rootHook + (args.shellHook or "") + "\n" + quest.lib.mbxShellHook; })` (always setting `QUEST_DEV_SHELL` and putting `mbx`'s Cargo shim first on `PATH`, without forcing all `presetPackages` onto lightweight specialized shells like `devShells.cache` or `devShells.android`).
  - Pass `{ inherit pkgs system mkShell rustToolchain treefmt; }` directly to `perSystem` with no `builtins.functionArgs` / `builtins.intersectAttrs` compatibility shim (per root `AGENTS.md`: pre-production, change directly and require `...` in `perSystem` when callers ignore extra attributes, which also keeps `{ pkgs, ... }@args` working cleanly). Update `quest`'s own `flake.nix` and `test/fixtures/mk-flake/` callers in the same PR.
- **Automatic `checks.bun-version` (`nix/mk-flake.nix`, `flake.nix`)**:
  - When `tsBun` is enabled and `has "package.json"` (unless `tsCfg.checkBunPin or true` is `false`), add `checks.bun-version` (overridable by `own.checks`), implemented via `pkgs.runCommand "bun-version"` reading `${self}/package.json` at check build time (`jq -r '.packageManager // ""'`): if it starts with `bun@`, assert the version equals `${pkgs.bun.version}`, else pass when `packageManager` is absent or non-Bun.
  - Because `package.json` is never read at Nix evaluation time, `devShells.*` derivations remain invariant to `package.json` edits (preserving `packages/cli/src/ci/task-cache.ts`'s probe invariant).
  - Remove the duplicate `checks.bun-version` definition from `quest`'s own `flake.nix` so `quest` dogfoods `mkFlake`'s built-in check directly.
- **Docs & tests (`docs/nix.md`, `flake.nix` `checks.mk-flake`, `test/fixtures/mk-flake/`)**:
  - Document `mkShell`, `rustToolchain`, `treefmt`, and `checks.bun-version` (including `ts.checkBunPin = false`) in `docs/nix.md`, update the quickstart `perSystem` example (`docs/nix.md:18`) from `{ pkgs, system }:` to `{ pkgs, ... }:`, and note that downstream callers add `...` when bumping their Quest pin.
  - Extend `flake.nix`'s `checks.mk-flake` test matrix to assert:
    1. A `{ pkgs, system, mkShell, rustToolchain, ... }:` caller builds an extra devShell that sets `QUEST_DEV_SHELL` and runs `mbxShellHook`;
    2. `checks.bun-version` passes on a matching `bun@<ver>` `packageManager`, passes when `packageManager` is absent, and fails on a mismatched `bun@0.0.0` pin;
    3. Editing `package.json` does not change `devShells.default.drvPath` or `devShells.js.drvPath`.
- **Verification**: `nix flake check`, `just check`, and `just test`.

## Related

- [Unified Nix-backed CI runner, flake helper, and shared workflows](/quest/m0/ci/README.md)
