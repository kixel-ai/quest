# [S] Fix mise worktree config isolation and Windows PATH delta handling

## Goal

Fix two `mise` environment bugs in `quest test` and `quest fmt` without changing cached Nix dev-shell behavior:

- **Worktree/submodule `.git` file breakage on all platforms:** `isolated()` (`packages/cli/src/ci/mise.ts`) sets `MISE_CONFIG_DIR`, `MISE_GLOBAL_CONFIG_FILE`, and `MISE_SYSTEM_CONFIG_DIR` under `join(resolve(top), ".git", "quest-no-mise-config")`. In every linked Git worktree (`quest start`, T3 worktrees) and submodule, `<top>/.git` is a regular file, causing `ENOTDIR` instead of `ENOENT` when `mise` probes those paths.
- **Windows `Path`/`PATH` duplication and moved-segment loss in `miseEnvironment()`:** `unshimmed()` folds `Path` to `PATH`, but `mise env --json` on Windows can emit `"Path"` (creating duplicate `Path` + `PATH` entries) or move an already-present `<mise>/installs/...` directory ahead of `/usr/bin` under `MISE_ACTIVATE_AGGRESSIVE=1`, which `diffShellEnvironment()`'s strict suffix match drops into `delta.set` rather than prepending cleanly.

Non-goals: modifying Nix's cached `diffShellEnvironment()` / `sharedShellEnvironment()` rules (which key shared Nix dev-shell cache entries on `prepend`-only `PATH` deltas), or migrating `quest.toml` tasks onto `mise` ([`mise-windows-toolchain-cache.md`](/quest/m0/ci/mise-windows-toolchain-cache.md)).

## Hosts

- windows - verify `mise` in a linked worktree and Windows `"Path"` / reordered `PATH` handling

## Plan

1. **Resolve the real gitdir for `mise` isolation (`packages/cli/src/ci/mise.ts`):**
   - In `isolated()`, replace `join(root, ".git", "quest-no-mise-config")` with `join(gitDir, "quest-no-mise-config")` where `gitDir` is resolved via `git(top, ["rev-parse", "--path-format=absolute", "--git-dir"])`, so `MISE_CONFIG_DIR`, `MISE_GLOBAL_CONFIG_FILE`, and `MISE_SYSTEM_CONFIG_DIR` always resolve to a nonexistent path (`ENOENT`, never `ENOTDIR`) in main checkouts, linked worktrees, and submodules across Linux, macOS, and Windows.

2. **Fold `"Path"` and preserve moved-to-front segments strictly for `mise` (`packages/cli/src/ci/mise.ts`, `packages/cli/src/ci/task-cache.ts`):**
   - In `miseEnvironment()` (`packages/cli/src/ci/mise.ts`), fold any case variant of `PATH` (such as `"Path"`) returned by `mise env --json` into `"PATH"` on `win32` before building the delta.
   - Keep `diffShellEnvironment()` unchanged for cached Nix dev shells (`sharedShellEnvironment()` in `packages/cli/src/ci/task-cache.ts`). Inside `mise.ts`, compute `delta.prepend.PATH` for `mise` (which is always resolved fresh per run and never written to the Nix shell cache) by finding the longest unchanged trailing suffix of `stable.PATH` matching the tail of `set.PATH` (comparing case-insensitively and ignoring trailing slashes on `win32`) and prepending every segment ahead of that suffix — including tool directories `mise` moved forward from later in `PATH` — falling back to `delta.set.PATH` only if the trailing suffix is empty or segments were removed.
   - Ensure `applyShellEnvironmentDelta()` replaces any existing case variant of `PATH` on `win32` instead of writing duplicate `Path` + `PATH` keys.

3. **Verification:**
   - Add unit tests in `packages/cli/test/test-mise.test.ts` covering `miseEnvironment()` inside a linked Git worktree (where `<top>/.git` is a regular file), `mise env --json` returning `"Path"`, and `mise` moving an existing `<mise>/installs/...` entry ahead of `/usr/bin` (verifying the locked tool wins and no duplicate `Path`/`PATH` keys exist).
   - Run `just check` and `just test`.

## Related

- [`mise-windows-toolchain-cache.md`](/quest/m0/ci/mise-windows-toolchain-cache.md) - rolls out mise-backed Windows tasks in `quest.toml`
- [`windows-check-biome-mise.md`](/quest/m0/ci/windows-check-biome-mise.md) - runs Biome under Windows mise tasks
