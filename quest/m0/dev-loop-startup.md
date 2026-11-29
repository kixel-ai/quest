# [S] Cut the rest of quest worktree startup and re-measure Nix shell entry

## Goal

`quest worktree` creation and its Claude Code hooks spend no avoidable time on `git` spawns or the main checkout's disk walk, and Nix dev shell entry is re-measured now that `quest run` captures the dev shell's environment once, keeping the toolchain-identity guarantee.

## Plan

Decided 2026-11-29 (maintainer, comment on [kixel-ai/quest#1020](https://github.com/kixel-ai/quest/pull/1020)), replacing the 2026-11-28 decision to cache disk-usage accounting:

- ✅ **Drop disk accounting from `quest worktree`:** admission no longer walks every registered checkout or enforces a capacity cap; `quest worktree capacity` and the registry's `capacity` are gone, and one `statfs` check remains that the new reserve fits in free space (rejected: charging every active checkout's full reserve; keeping a 10-minute footprint cache). Concurrent builds that fill the disk fail with `ENOSPC`.

That landed in #1020: `WorktreeCreate` fell from a median 2.7 s to 0.13 s on a `kixel-ai/quest` clone and from 4.0 s to 0.66 s on a `moq-dev/moq` clone, measured on a loaded macOS host (load 11 to 18) against an 8-checkout registry. What is left, each worth doing only if it still shows in a fresh measurement:

- **`git` spawns:** `WorktreeCreate` runs 13 `git` processes at about 10 ms each (`mainCheckout` twice over, `rev-parse --show-toplevel` and `check-ignore` twice each, `ls-files --stage` twice and `worktree list` twice at the end). Pass what the hook already knows into `create` and `exclude` instead of asking Git again.
- **`derivedDefaults(main)`:** a synchronous walk of the main checkout's disk usage on every create for its default reserve, 11 ms on this repository and 180 ms on one with a 0.5 GB `node_modules`; measure a repository with a multi-gigabyte `target/` before caching it per repository.
- **Nix dev shell entry:** `nix develop` is about 0.2 s warm when quiet, of which the `mkFlake` `shellHook` is 14 ms, not worth trimming. `quest run` now captures the environment with one `nix develop --command env -0`; re-measure a cached `quest run` and drop this item if nothing quest-owned remains.

Non-goals: `dev-shell-hook` and the agent loaders, which live in `kixel-ai/dotfiles`.

Tests cover whatever changes; PR validation reports before and after timings.

## Related

- [Speed up kixel-ai/quest's check and test loop](/quest/m0/fast-check/README.md) - cuts check and test runtime after startup
