# [S] Cut the rest of quest worktree startup and re-measure Nix shell entry

## Goal

`quest worktree` creation and its Claude Code hooks spend no avoidable time on `git` spawns or the main checkout's disk walk, and Nix dev shell entry is re-measured once [A cached task pass covers the environment the task ran with](/quest/m0/ci/task-cache-environment.md) lands, keeping the toolchain-identity and disk-budget guarantees.

## Plan

Measured 2026-11-28 on this host under load 10 to 20 (see PR [kixel-ai/quest#1020](https://github.com/kixel-ai/quest/pull/1020)); that PR cached per-checkout footprints in admission (`WorktreeCreate` median 2.2 s to 0.3 s warm on a 11-checkout registry), the largest cost by far. What is left, each worth doing only if it still shows in a fresh measurement:

- **`git` spawns:** `WorktreeCreate` runs 13 `git` processes at about 10 ms each (`mainCheckout` twice over, `rev-parse --show-toplevel` and `check-ignore` twice each, `worktree list` twice at the end). Pass what the hook already knows into `create` and `exclude` instead of asking Git again.
- **`derivedDefaults(main)`:** a synchronous walk of the main checkout's disk usage on every create, 11 ms on this repository and 180 ms on one with a 0.5 GB `node_modules`; measure a repository with a multi-gigabyte `target/` before caching it per repository next to the footprints.
- **Nix dev shell entry:** `nix develop` is about 0.2 s warm, of which the `mkFlake` `shellHook` is 14 ms, not worth trimming. The cost that matters is `devShell()`'s `nix eval --apply` in `quest run`, a full evaluation of about 600 ms because it misses Nix's eval cache, which the one-shot `nix develop --command env -0` capture in the quest above removes. Re-measure after it lands and drop this item if nothing quest-owned remains.

Non-goals: `dev-shell-hook` and the agent loaders, which live in `kixel-ai/dotfiles`.

Tests cover whatever changes; PR validation reports before and after timings.

## Related

- [Speed up kixel-ai/quest's check and test loop](/quest/m0/fast-check/README.md) - cuts check and test runtime after startup
