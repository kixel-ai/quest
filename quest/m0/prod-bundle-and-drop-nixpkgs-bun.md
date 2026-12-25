# [S] Ship NODE_ENV=production bundles and drop redundant nixpkgs-bun input

## Goal

Set `NODE_ENV=production` on every `bun build` bundle/compile step so `dist/quest.js`, release binaries, and `quest-land.js` stop bundling `micromark`'s development build (`debug`, `supports-color`, `ms`, `devlop`, and per-token assertions), and remove the redundant `nixpkgs-bun` flake input now that `nixpkgs` already ships Bun 1.4.5.

Non-goals: enabling full minification (`--production` or `--minify-*`), upgrading Bun to 1.5.x (remains in [bun-1-5-pin.md](/quest/m1/bun-1-5-pin.md)), replacing `mdast`/`micromark`, or touching `flake-utils` (kept until [#2358](https://github.com/kixel-ai/quest/issues/2358) removes `token-max`).

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` dependency audit):

- ✅ Pass `NODE_ENV=production` only (no minification) to all `bun build` calls so stack traces stay readable while dropping all 56 `micromark/dev/*` files and dev-only packages (`debug`, `supports-color`, `ms`, `devlop`, `micromark-util-symbol`), cutting `quest check` by ~41% (331 ms → 197 ms), `--version` by ~16% (63.5 ms → 53.5 ms), and bundle size by ~50 KB on both `dist/quest.js` and `quest-land.js` (rejected: `--production` full minification, which mangles identifiers/lines in stack traces; `--minify-syntax --minify-whitespace`, which collapses line numbers).
- ✅ Split dropping `nixpkgs-bun` out of blocked [bun-1-5-pin.md](/quest/m1/bun-1-5-pin.md) and land it now because `flake.lock` already pins `nixpkgs` and `nixpkgs-bun` to the exact same revision (Bun 1.4.5) and no downstream repository references `quest/nixpkgs-bun`, saving ~524 ms (-33%) on every uncached Nix evaluation (rejected: waiting for Bun 1.5.x in `nixpkgs-unstable`).

Implementation and verification checklist:

- **Production bundle condition**:
  - Set `NODE_ENV=production` on `bun build` in `packages/cli/package.json` (`bundle` and `compile` scripts, using cross-platform syntax or `bun` env handling that works on Windows in `tests.windows-test` as well as Unix), `nix/package.nix` (`buildPhase`), `nix/land.nix` (`buildPhase`), and `.github/workflows/release.yml` (`build_unix` and `build_windows`).
  - Confirm `nix/package.nix`'s `@quest-version@` placeholder substitution and `installCheckPhase` still pass unchanged.
  - Add a lightweight regression assertion (e.g. in `scripts/release/lifecycle-check.ts` or a dedicated bundle test) verifying the built `dist/quest.js` contains no `micromark/dev/` or `node_modules/debug` modules.
- **Drop `nixpkgs-bun`**:
  - Remove `nixpkgs-bun` from `flake.nix` (`inputs`, `outputs` args, and the `bun` overlay in `overlays`) and refresh `flake.lock` (`nix flake lock`) so only `nixpkgs` provides `pkgs.bun`.
  - Confirm `checks.<system>.bun-version`, `checks.<system>.package`, `checks.<system>.mk-flake`, `packages.<system>.quest-land`, `just check`, and `just test` pass.

## Related

- [Upgrade shared Bun pin to 1.5.x](/quest/m1/bun-1-5-pin.md) - previously carried the `nixpkgs-bun` removal alongside the Bun 1.5 upgrade
- [#2226](https://github.com/kixel-ai/quest/issues/2226) - Bun 1.5 upgrade issue
