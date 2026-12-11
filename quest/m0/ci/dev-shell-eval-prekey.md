# [S] Pre-key dev-shell derivation lookup in quest test

## Goal

Skip `nix path-info --derivation` in `quest test` when a worktree-local pre-key hits a cached `drvPath`, keying on the existing `shellPatterns(repo)` (`flake.nix`, `flake.lock`, `[repo] shell`) plus the shell output name, Nix system, and Nix settings, and fail loud when a flake imports or reads a repository file outside `shellPatterns(repo)` so an incomplete `[repo] shell` never serves a stale shell.

Non-goals: adding a new `quest.toml` opt-in such as `[repo] shell_eval_cache`, sharing pre-key entries across worktrees before worktree-local caching is proven, weakening `cachedShellEnvironment`'s existing `NIX_GCROOT`, `mbx` shim, or opt-out provenance checks, or implementing per-task `dev_shell` definitions (owned by [per-task-shells.md](/quest/m0/ci/per-task-shells.md)).

## Plan

Decided 2026-12-11 (maintainer, `/quest-run`): ✅ key the worktree-local dev-shell `drvPath` pre-key on the existing `shellPatterns(repo)` (`flake.nix`, `flake.lock`, `[repo] shell`) plus the shell output name, Nix system, and Nix settings with no new `quest.toml` config, and include a check that flags a flake importing or reading a file outside those patterns so an incomplete `[repo] shell` fails loudly instead of serving a stale shell (rejected: a new `[repo] shell_eval_cache` opt-in; closing the issue).

Implementation design (`packages/cli/src/test.ts`, `packages/cli/src/task-cache.ts`, `packages/core/src/core/manifest.ts`, `quest.toml`, `test/task-cache.test.ts`, `test/test.test.ts`):

1. **Worktree-local `drvPath` pre-key (`packages/cli/src/task-cache.ts`, `packages/cli/src/test.ts`):**
   - Today `quest test` always runs `devShell()` (`packages/cli/src/test.ts:572-610`, `packages/cli/src/task-cache.ts:277-302`) before `cachedShellEnvironment()` (`packages/cli/src/task-cache.ts:497-516,622-659`). On a dirty working tree, Nix disables its eval cache, so every per-task `quest test` call re-copies and re-evaluates the flake (3-4 s each, 7x in `moq-dev/moq.pro` per [moq-dev/moq.pro#6111](https://github.com/moq-dev/moq.pro/pull/6111)) even when only non-Nix source files changed.
   - Add a worktree-local disk cache mapping a pre-key to the resolved `drvPath`. Key it on:
     - schema version,
     - canonical checkout top (`canonicalPath(top)`, keeping cache scope worktree-local),
     - shell output name (default `"default"`, matching the output resolved by `devShell()` so [per-task-shells.md](/quest/m0/ci/per-task-shells.md) composes cleanly),
     - `nixSystem()`,
     - Nix evaluation settings affecting flake resolution (such as `NIX_PATH`, `NIX_USER_CONF_FILES`, and `nix.conf` state), and
     - the tracked-file membership and working-tree content/mode hashes of every path matching `shellPatterns(manifest.repo)` (`packages/core/src/core/manifest.ts:123-132,767-769`), reflecting what a Git flake reads (working-tree bytes of tracked files, ignoring untracked files while invalidating if a matching file is added or removed from Git's index).
   - Bypass the pre-key (falling back to live `devShell()`) under the same opt-out / isolation conditions as `cachedShellEnvironment`: `--no-cache`, `--no-local-cache`, `manifest.repo.shellEnvCache === false`, `QUEST_NO_SHELL_ENV_CACHE=1`, or inline `NIX_CONFIG`.
   - On a pre-key hit, verify the cached `drvPath` still exists in the Nix store before reusing it; if missing (for example, after GC), fall back to `devShell()` and refresh the entry. Keep `cachedShellEnvironment`'s existing provenance checks (`NIX_GCROOT` existence, `mbx` shim stability, sensitive/ephemeral env guard) intact.
2. **Loud completeness check for `[repo] shell`:**
   - Ensure an incomplete `[repo] shell` fails loudly instead of silently serving a stale `drvPath`: detect when evaluating the flake's dev shell imports or reads a repository file outside `shellPatterns(repo)` and surface an actionable error naming the missing path(s) to add to `[repo] shell`.
   - Audit `kixel-ai/quest`'s own `quest.toml` (`shell = ["nix/"]`): `flake.nix` imports `./nix/lock.nix`, which reads `../bun.lock` (`nix/lock.nix:13`), so update `quest.toml`'s `[repo] shell` (and verify `mkFlake` auto-detected files like `rust-toolchain.toml` work cleanly for downstreams) so `quest`'s gate passes under the completeness check.
3. **Overlap with per-task shells:**
   - [Export per-language dev shells from mkFlake and add optional dev_shell key to quest.toml](/quest/m0/ci/per-task-shells.md) also updates `devShell()` in `packages/cli/src/test.ts` and `packages/cli/src/task-cache.ts` to resolve named outputs (`devShells.<system>.<name>`). Including the shell output name in the pre-key here keeps both quests composable regardless of merge order.
4. **Verification:**
   - Unit tests covering: pre-key hit skipping `nix path-info --derivation` on a dirty non-Nix edit; invalidation on edits to `flake.nix`, `flake.lock`, or `[repo] shell` files, and on tracked-state changes (`git add` of a matching file); worktree isolation across distinct checkouts; fallback and refresh when a cached `drvPath` disappears or opt-out flags are set; and loud failure when a flake reads a repo file outside `shellPatterns(repo)`.
   - Measure before/after wall and CPU time on repeated dirty-tree `quest test` invocations (unchanged routes, non-Nix edit, and imported Nix input edit) and record the numbers in PR `## Validation`.

## Required

- [Eliminate quest test hashing, parsing, and worktree env-cache overhead](/quest/m0/ci/test-engine-overhead.md) - refactors `devShell()` / `cachedShellEnvironment()` and tree scanning in `test.ts` and `task-cache.ts` that this builds on

## Closes

- [#1802](https://github.com/kixel-ai/quest/issues/1802)

## Related

- [Export per-language dev shells from mkFlake and add optional dev_shell key to quest.toml](/quest/m0/ci/per-task-shells.md) - also extends `devShell()` resolution with named `dev_shell` outputs; pre-key includes the output name so both compose cleanly
