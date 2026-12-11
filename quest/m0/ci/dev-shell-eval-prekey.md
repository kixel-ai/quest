# [S] Pre-key dev-shell derivation lookup in quest test

## Goal

Skip `nix path-info --derivation` in `quest test` when a worktree-local pre-key hits a cached `drvPath`, keying on the existing `shellPatterns(repo)` (`flake.nix`, `flake.lock`, `[repo] shell`) plus `mkFlake`'s root-probe surface, the shell output name, and Nix system, with no new `quest.toml` config, and fail loud when a flake imports or probes a repository file outside that key so an incomplete `[repo] shell` never serves a stale shell.

Non-goals: adding a new `quest.toml` opt-in such as `[repo] shell_eval_cache`, adding root manifests like `package.json` or `Cargo.toml` to `[repo] shell` (which would cause `affectedTasks` to select every Nix test on routine manifest edits), sharing pre-key entries across worktrees before worktree-local caching is proven, weakening `cachedShellEnvironment`'s existing `NIX_GCROOT`, `mbx` shim, or opt-out provenance checks, or implementing per-task `dev_shell` definitions (owned by [per-task-shells.md](/quest/m0/ci/per-task-shells.md)).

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
     - tracked-file membership and working-tree content/mode hashes of every path matching `shellPatterns(manifest.repo)` (`packages/core/src/core/manifest.ts:123-132,767-769`), reflecting what a Git flake reads (working-tree bytes of tracked files, ignoring untracked files while invalidating if a matching file is added or removed from Git's index), and
     - `mkFlake`'s built-in root-probe surface (`nix/mk-flake.nix:37-74`), keyed directly without adding these files to `[repo] shell` (so `affectedTasks` at `packages/core/src/core/manifest.ts:853` does not select every Nix test on routine manifest edits):
       - tracked presence/absence bit (including negative/absent state) for each root path probed via `builtins.pathExists` (`Cargo.toml`, `package.json`, `tsconfig.json`, `pyproject.toml`, `biome.jsonc`, `biome.json`, `.github`, `.taplo.toml`, `taplo.toml`), and
       - tracked presence/absence plus working-tree content hash for `rust-toolchain.toml` (probed and read via `builtins.readFile` at `nix/mk-flake.nix:69-74`).
   - Bypass the pre-key (evaluating live via `devShell()` without reading or writing a pre-key entry) under `--no-cache`, `--no-local-cache`, `manifest.repo.shellEnvCache === false`, `QUEST_NO_SHELL_ENV_CACHE=1`, or non-default Nix evaluation overrides (inline `NIX_CONFIG`, `NIX_PATH`, `NIX_USER_CONF_FILES`), and whenever completeness cannot be established.
   - On a pre-key hit, verify the cached `drvPath` still exists in the Nix store before reusing it; if missing (for example, after GC), fall back to `devShell()` and refresh the entry. Keep `cachedShellEnvironment`'s existing provenance checks (`NIX_GCROOT` existence, `mbx` shim stability, sensitive/ephemeral env guard) intact.
2. **Loud completeness check by filtered-source evaluation:**
   - Because Nix does not expose a built-in read trace for flake evaluation, enforce completeness on a pre-key miss (zero extra Nix cost on hits) by evaluating the dev shell against a filtered temporary tree containing only the pre-keyed tracked inputs: every tracked file matching `shellPatterns(repo)`, `rust-toolchain.toml` when tracked, and minimal empty placeholders for tracked `mkFlake` `pathExists`-only probes (`Cargo.toml`, `package.json`, `tsconfig.json`, `pyproject.toml`, `biome.jsonc`, `biome.json`, `.github`, `.taplo.toml`, `taplo.toml` when not already matched by `shellPatterns(repo)`).
   - Compare the filtered evaluation against the real checkout's `devShell()` `drvPath`:
     - If the filtered evaluation fails with a missing path (for example, `nix/lock.nix:13` reading `../bun.lock` when `bun.lock` is omitted from `[repo] shell`), fail loudly naming the missing file to add to `[repo] shell`.
     - If the filtered evaluation succeeds with a different `drvPath` than the real checkout (catching `builtins.pathExists` / `builtins.readDir` probes or derivations that capture `self` outside the pre-key), fail loudly explaining that the dev shell depends on repository files outside `shellPatterns(repo)` (or on `self` directly) rather than caching a potentially stale `drvPath`.
     - If a custom flake uses an existence probe on a currently absent path outside both `shellPatterns(repo)` and `mkFlake`'s probed list (where completeness cannot be proven ahead of time) or an evaluation layout where filtered comparison is unsupported, evaluate live without storing a pre-key entry.
   - Audit `kixel-ai/quest`'s own `quest.toml`: `flake.nix:78-95` calls `./nix/lock.nix`, which reads `../bun.lock` (`nix/lock.nix:13`) to build the `prettier` formatter inside `devShells.default`, so add `bun.lock` to `[repo] shell` in `quest.toml` (confirming `devShells.default` passes the filtered completeness check).
3. **Overlap with per-task shells:**
   - [Export per-language dev shells from mkFlake and add optional dev_shell key to quest.toml](/quest/m0/ci/per-task-shells.md) also updates `devShell()` in `packages/cli/src/test.ts` and `packages/cli/src/task-cache.ts` to resolve named outputs (`devShells.<system>.<name>`). Including the shell output name in the pre-key here keeps both quests composable regardless of merge order.
4. **Verification:**
   - Unit tests covering: pre-key hit skipping `nix path-info --derivation` on a dirty non-Nix edit; invalidation on edits to `flake.nix`, `flake.lock`, `[repo] shell` files, or `rust-toolchain.toml`; invalidation on absent-to-present tracked transitions (`git add` of a newly created `rust-toolchain.toml` or `pyproject.toml`, and `git add` of a new `[repo] shell` file); no `affectedTasks` fan-out from `mkFlake`'s root-probe files; worktree isolation across distinct checkouts; fallback and refresh when a cached `drvPath` disappears or opt-out/non-default Nix env flags are set; and loud failure when a flake reads or `pathExists`-probes a repo file outside `shellPatterns(repo)` and `mkFlake`'s probes.
   - Measure before/after wall and CPU time on repeated dirty-tree `quest test` invocations (unchanged routes, non-Nix edit, and imported Nix input edit) and record the numbers in PR `## Validation`.

## Required

- [Eliminate quest test hashing, parsing, and worktree env-cache overhead](/quest/m0/ci/test-engine-overhead.md) - refactors `devShell()` / `cachedShellEnvironment()` and tree scanning in `test.ts` and `task-cache.ts` that this builds on

## Closes

- [#1802](https://github.com/kixel-ai/quest/issues/1802)

## Related

- [Export per-language dev shells from mkFlake and add optional dev_shell key to quest.toml](/quest/m0/ci/per-task-shells.md) - also extends `devShell()` resolution with named `dev_shell` outputs; pre-key includes the output name so both compose cleanly
