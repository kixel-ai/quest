# [S] Scope quest.toml Nix and binary-cache checks to declared features

## Goal

Allow non-Nix and bring-your-own-Nix repositories to use `quest.toml` (`[repo] auto_merge = false`, `[fmt]` with `nix = false`, or `[tests.*]` with `nix = false`) without failing `quest check` or `quest merge`, while preserving `flake.nix` and `nix.kixel.quest` validation for repositories that declare Nix tasks or Kixel cache outputs.

Non-goals: changing how `quest test` runs Nix tasks, changing `quest cache push`, or relaxing `nix.kixel.quest` checks on Kixel/MoQ repositories that set `[repo] cache` or `[repo] task_cache` with Nix tasks.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan`, amending the 2026-11-26 rule in [unified Nix CI](/docs/decisions/2026-11-26-nix-ci-and-caches.md)): ✅ derive `flake.nix` and `nix.kixel.quest` validation in `manifestProblems()` from the features `quest.toml` actually declares (rejected: dropping the `nix.kixel.quest` check from `quest check` entirely; keeping `quest.toml` Nix+Kixel-only and only editing docs).

Implementation:

- **`packages/cli/src/ci/test.ts`**:
  - Replace the unconditional `flake.nix` and `cacheProblem()` gates in `manifestProblems()` with feature-driven checks:
    - `needsFlake`: `manifest.repo.cache.length > 0 || manifest.repo.shell.length > 0 || manifest.fmt?.nix === true || manifest.tasks.some((task) => task.nix)`. Require a regular root `flake.nix` only when `needsFlake` is true, naming the declaring feature(s) in the error message.
    - `needsKixelCache`: `manifest.repo.cache.length > 0 || (manifest.repo.taskCache !== null && needsFlake)`. Require `flake.nix`'s `nixConfig` to list `NIX_CACHE` (`https://nix.kixel.quest`) and `NIX_CACHE_KEY` only when `needsKixelCache` is true.
  - Keep `flakeProblem()` intact for `quest test` (`packages/cli/src/ci/test.ts:594` calls it before running Nix tasks; reuse or align it with `manifestProblems()`'s `needsFlake` check without changing `quest test`'s missing-flake error).
- **Docs**:
  - Update `docs/ci.md` (the `quest.toml` / `flake.nix` section) and `docs/nix.md` (and `llms.txt` if landed) to state the exact feature-driven rules instead of claiming any `quest.toml` requires `flake.nix` and `nix.kixel.quest`.
- **Tests (`packages/cli/test/test.test.ts`, `packages/cli/test/landed.test.ts`)**:
  - Keep existing `nixConfig` parser and `quest merge` manifest-check tests passing by declaring `[repo] cache` or `[repo] task_cache` + a Nix task on their Kixel fixtures.
  - Add unit tests verifying that `manifestProblems()` accepts: `[repo] auto_merge = false` alone with no `flake.nix`, `[fmt]` with `nix = false` and no `flake.nix`, `[tests.*]` with `nix = false` and no `flake.nix`, and Nix tasks with a plain `flake.nix` lacking `nix.kixel.quest` when neither `[repo] cache` nor `[repo] task_cache` is set; and still rejects missing `flake.nix` on Nix tasks/`[repo] shell`/`[repo] cache` and missing `nix.kixel.quest` when `[repo] cache` or `task_cache` + Nix tasks are set.
