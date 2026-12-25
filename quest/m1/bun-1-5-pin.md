# [S] Upgrade shared Bun pin to 1.5.x

## Goal

Upgrade Quest's shared Nixpkgs Bun pin, `packageManager`, and `@types/bun` to Bun 1.5.x once `nixpkgs-unstable` ships it, keeping all existing formatting, type-checking, blocking-stdio, packaged CLI, and Windows checks green.

Non-goals: adopting AOT `bun compile`, `bun fmt`, `bun check`, `packages/web` Vitest migration, or removing Windows `EFAULT` guards.

## Plan

Decided 2026-12-18 (maintainer, `/quest-import` of [#2226](https://github.com/kixel-ai/quest/issues/2226)):

- ✅ Bump Quest's shared `nixpkgs` input once `nixpkgs-unstable` ships Bun 1.5.x (rejected: bumping a separate Bun nixpkgs input; closing until nixpkgs updates). Amended 2026-12-25 (maintainer, `/quest-plan` dependency audit): ✅ dropping the already-redundant `nixpkgs-bun` overlay input was split out into [prod-bundle-and-drop-nixpkgs-bun.md](/quest/m0/prod-bundle-and-drop-nixpkgs-bun.md) to land immediately at Bun 1.4.5 instead of waiting on Bun 1.5.x.
- ✅ Drop all five bundled adoption items from [#2226](https://github.com/kixel-ai/quest/issues/2226):
  - AOT `bun compile` (experimental, does not support `--target` cross-compilation used by `.github/workflows/release.yml`, and Nix packaging ships a JS bundle; rejected: bundling AOT or adding a separate AOT spike now).
  - `bun fmt` (formatter-only; conflicts with the settled root Biome formatter + linter migration in biome.md).
  - `bun check` (overlaps the settled `tsc -b` project-references consolidation in [#2399](https://github.com/kixel-ai/quest/pull/2399) on native TypeScript 7.0.2).
  - `packages/web` Vitest migration (stale: `packages/web/vitest.config.ts` was already deleted in [#1780](https://github.com/kixel-ai/quest/pull/1780) and `packages/web` is slated for deletion in the completed legacy Worker retirement).
  - Windows `EFAULT` recheck (stale: `quest/m1/bun-efault.md` was retired in [#1763](https://github.com/kixel-ai/quest/pull/1763) and upstream `oven-sh/bun#48811` remains open, so keep existing `EFAULT` guards).

Implementation and verification checklist:

- Update `flake.lock` (`nixpkgs`) to a `nixpkgs-unstable` revision shipping Bun 1.5.x (and drop `nixpkgs-bun` too if [prod-bundle-and-drop-nixpkgs-bun.md](/quest/m0/prod-bundle-and-drop-nixpkgs-bun.md) has not yet merged).
- Update `packageManager` and `@types/bun` in `package.json` and refresh `bun.lock` (matching `flake.nix`'s `bun-version` parity check).
- Verify blocking-stdio behavior (`packages/cli/test/gate.test.ts` / [#528](https://github.com/kixel-ai/quest/pull/528)) and the two `setTimeout(..., 0)` test sites (`packages/cli/test/cache-push.test.ts`, `packages/cli/test/disk-cache.test.ts`), along with any Bun 1.5.x runtime or `@types/bun` breakage.
- Verify packaged CLI, `quest-land`, and server derivations (`nix/package.nix`, `nix/land.nix`, `nix/server.nix`), downstream `lib.mkFlake` compatibility (`nix flake check`), existing Windows `EFAULT` guards, `just check`, and `just test`.

## Waiting

- NixOS/nixpkgs: ship Bun 1.5.x in pkgs/by-name/bu/bun/package.nix on nixpkgs-unstable (currently 1.4.5; check with gh api repos/NixOS/nixpkgs/contents/pkgs/by-name/bu/bun/package.nix?ref=nixpkgs-unstable).

## Closes

- [#2226](https://github.com/kixel-ai/quest/issues/2226)

## Related

- [Ship NODE_ENV=production bundles and drop redundant nixpkgs-bun input](/quest/m0/prod-bundle-and-drop-nixpkgs-bun.md) - removes the redundant `nixpkgs-bun` input immediately at Bun 1.4.5
