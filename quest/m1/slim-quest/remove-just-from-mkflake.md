# [XS] Remove pkgs.just from mkFlake presetPackages

## Goal

Remove `pkgs.just` from `presetPackages` in `nix/mk-flake.nix` (and its `just` comment in `repoNames`) once `quest run` has shipped and every downstream Quest repository has migrated off `justfile` or explicitly pinned `pkgs.just` in its own `shell.packages`, so `mkFlake`'s default dev shell no longer carries a dead task runner.

Non-goals: migrating downstream repositories in this quest or breaking unmigrated repositories before their migration lands.

## Plan

- Remove `pkgs.just` from `presetPackages` (`nix/mk-flake.nix:209-218`) and update the `just` example in the `repoNames` comment (`nix/mk-flake.nix:259-260`).
- Verification: `nix flake check`, `just check` (or its `quest run` equivalent once migrated), and `just test` pass.

## Waiting

- Downstream Quest repositories: all 12 downstream repositories listed in `AGENTS.md` (`kixel-ai/dotfiles`, `moq-dev/moq`, `moq-dev/moq.pro`, `kixel-ai/rind`, `kixel-ai/kixel.ai`, `kixel-ai/rattle2`, `kixel-ai/swole`, `moq-dev/studio`, `moq-dev/kodecs`, `moq-dev/web-transport`, `kixel-ai/crabx`, and `kixel-ai/token-max`) have migrated off `justfile` to `quest run` or explicitly pinned `pkgs.just` in their own `shell.packages`.

## Required

- [Adopt quest run and language recipes in Quest](/quest/m0/ci/quest-run-and-language-recipes.md)

## Closes

- [#2785](https://github.com/kixel-ai/quest/issues/2785)
