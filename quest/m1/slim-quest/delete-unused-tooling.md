# [M] Delete unused repo tooling, quest mise, and backwards-compat shims

## Goal

Delete `quest init --configs` (managed config templates), `quest lint`, `quest new`, `quest mise` (plus this repository's `mise.toml`/`mise.lock` and `pkgs.mise` in `nix/mk-flake.nix`), and pre-production backwards-compatibility shims in `manifest.ts`, `init.ts`, and `resolve.ts`, removing ~2,100+ LOC of unused code with zero internal or customer demand.

Non-goals: removing `packages/cli/src/lock.ts` (shared OS file lock used by `quest advise` and the land queue), `quest test` (`quest.toml`), `quest.lib.mkFlake`, `quest fmt`, or `quest init` for quest-tree/skill/merge-driver setup.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` feature audit across 22 internal repositories):
- ✅ Delete `quest init --configs`, `quest lint`, and `quest new` (`packages/core/src/core/configs.ts`, `packages/cli/src/lint.ts`, `packages/cli/src/scaffold.ts`; 1,682 LOC with 0/22 internal usage, not even in `quest` itself) (rejected: keeping `quest lint`; keeping all three).
- ✅ Delete `quest mise` (`packages/cli/src/mise.ts`; 459 LOC used only in `quest` itself) and `quest`'s `mise.toml`/`mise.lock`, superseding `quest/m0/mise-lock-macos-tuf.md` (rejected: keeping `quest mise`).

Implementation notes:
- Remove `quest lint`, `quest new`, `quest mise`, and the `--configs` flag on `quest init` from `packages/cli/src/main.ts`, along with `packages/cli/src/lint.ts`, `packages/cli/src/scaffold.ts`, `packages/cli/src/mise.ts`, and `packages/core/src/core/configs.ts`. Keep `packages/cli/src/lock.ts` intact (`advise.ts` and `land-daemon.ts` import `lockFile`).
- Remove managed-config drift checks from `quest check` (`packages/cli/src/setup.ts`).
- Delete root `mise.toml`, `mise.lock`, `[tests.quest-check-mise]` in `quest.toml`, and `pkgs.mise` from `nix/mk-flake.nix` (`quest.lib.mkFlake` currently has only two consumers, `crabx` and `quest`, and only `quest` carries `mise.toml`).
- Delete legacy backwards-compatibility shims that violate `AGENTS.md` pre-production rules: deprecated `quest.toml` migration error branches (`[tasks]`, `[repo] release`, `cargo = true`, `QUEST_CRATE`) in `packages/core/src/core/manifest.ts`, `LEGACY_ATTRIBUTES_LINE` in `packages/core/src/core/init.ts`, and `OLD_DRIVERS` in `packages/cli/src/resolve.ts`.
- Delete associated unit tests (`test/configs.test.ts`, `test/mise.test.ts`, `quest lint`/`quest new` cases) and update `README.md` and `docs/`.
- Downstream cleanup (including Windows `mise` shims) tracked in [kixel-ai/dotfiles#878](https://github.com/kixel-ai/dotfiles/issues/878).
- Verification: `just check` and `just test` pass.

## Closes

- [#1659](https://github.com/kixel-ai/quest/issues/1659)
