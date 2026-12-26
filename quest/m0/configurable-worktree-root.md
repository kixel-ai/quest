# [S] Allow host configuration of the quest worktree root directory

## Goal

Route `quest start` and `quest takeover` worktree creation through a shared helper that supports a host-configured external worktree root namespaced per repository, fails closed on invalid, missing/unmounted, or unwritable roots without falling back to `<main>/.worktrees`, and skips `.git/info/exclude` mutations when the resolved worktree path lies outside `main`.

Non-goals: changing the default `<main>/.worktrees` layout when no override is configured, editing `packages/cli/assets/skills/`, or rolling out host configuration and cleanup scripts (`save-worktrees`, `clean.sh` — tracked in downstream `kixel-ai/dotfiles#1694`).

## Plan

Decided 2026-12-26 (maintainer, /quest-import): ✅ configure the external worktree root via `QUEST_WORKTREES_DIR` env var overriding a `worktreesDir` field in `configDirectory(env)/config.json` (rejected: env var only).

Decided 2026-12-26 (maintainer, /quest-import): ✅ namespace repositories under an external root with a collision-free `<repo-basename>-<short-hash-of-canonical-main>` directory (or `<owner>-<repo>-<short-hash>` when `origin` exists, falling back to `<basename>-<short-hash>`), so two repositories with the same branch name never collide under a shared root.

Decided 2026-12-26 (maintainer, /quest-import): ✅ fail closed on mount/root validation: a configured root must be an absolute path that already exists and is a writable directory — never silently `mkdir -p` an unmounted `/scratch` onto `/`, and never fall back to `<main>/.worktrees` if validation fails or the mount disappears before `git worktree add`.

Decided 2026-12-26 (maintainer, /quest-import): ✅ unify `packages/cli/src/pr/takeover.ts` onto `branchCheckout(branch)` and the shared worktree-root helper alongside `packages/cli/src/pr/start.ts`, and skip `exclude(main)` whenever the resolved worktree path lies outside `main`.

Implementation:

- **Shared worktree-root resolver (`packages/cli/src/pr/start.ts` or new `packages/cli/src/pr/worktree-root.ts`, plus `packages/cli/src/sys/user-config.ts` / `packages/cli/src/telemetry/telemetry-config.ts`)**:
  - Read `QUEST_WORKTREES_DIR` from `env` first; if unset/empty, read `worktreesDir` from `join(configDirectory(env), "config.json")` via `readObject()` (validating `worktreesDir` is a non-empty string when present, and preserving existing fields such as `telemetry.hostMetrics`).
  - When no override is configured, resolve `<main>/.worktrees/<branchCheckout(branch)>` with `insideMain = true` (preserving existing default behavior).
  - When an override is configured:
    - Require an absolute path (`isAbsolute(root)`), verify it already exists, resolves via `realpathSync.native`, is a directory (rejecting regular files, broken symlinks, or missing/unmounted directories), and is writable (`accessSync(resolved, constants.W_OK | constants.X_OK)`). Never `mkdir -p` the configured root itself and never fall back to `<main>/.worktrees`.
    - Compute a stable, collision-free per-repo subdirectory using the canonical `main` checkout path (e.g., `<owner>-<repo>-<sha256(canonicalMain).slice(0, 8)>` when `origin` resolves to an owner/repo, else `<basename(canonicalMain)>-<sha256(canonicalMain).slice(0, 8)>`), create only that per-repo namespace directory under the already-mounted root if needed, and resolve `<root>/<repo-namespace>/<branchCheckout(branch)>`.
    - Determine `insideMain` by comparing canonical paths (`relative(canonicalMain, canonicalParent)` does not escape `main`).
- **Unify `start` and `takeover` (`packages/cli/src/pr/start.ts`, `packages/cli/src/pr/takeover.ts`)**:
  - Update `place()` in `packages/cli/src/pr/start.ts` to use the shared helper, calling `exclude(main)` only when `insideMain` is true and keeping existing stale-checkout / adoption safety checks intact.
  - Update `takeover()` in `packages/cli/src/pr/takeover.ts` to use the shared helper with `branchCheckout(branch)` (replacing `join(main, ".worktrees", branch.replaceAll("/", "-"))`) and call `exclude(main)` only when `insideMain` is true.
- **Help & docs (`packages/cli/src/commands/quest.ts`, `packages/cli/src/commands/pr.ts`, `docs/quest-log.md`, `docs/pull-requests.md`)**:
  - Update CLI help strings and docs to mention `QUEST_WORKTREES_DIR` / `config.json` `worktreesDir` alongside the `.worktrees/` default. Do not edit `packages/cli/assets/skills/`.
- **Overlap & downstream notes**:
  - Open refactors [#2630](https://github.com/kixel-ai/quest/pull/2630) and [#2643](https://github.com/kixel-ai/quest/pull/2643) also touch `packages/cli/src/pr/start.ts`, `packages/cli/src/commands/{quest,pr}.ts`, `packages/cli/src/telemetry/telemetry-config.ts`, and `packages/cli/test/start.test.ts`; merge cleanly with whichever lands first.
  - Downstream host rollout (`save-worktrees`, `clean.sh`, and Azure canary) is tracked in `kixel-ai/dotfiles#1694`.
- **Tests (`packages/cli/test/start.test.ts`, `packages/cli/test/takeover.test.ts`)**:
  - Keep existing default-path tests unchanged.
  - Add tests covering: `QUEST_WORKTREES_DIR`, `config.json` `worktreesDir`, env-over-config precedence, two repositories with the same branch name under one external root (no collision), external root leaving `.git/info/exclude` untouched, relative/missing/file/unwritable root failing closed without creating the root or falling back to `<main>/.worktrees`, and `takeover` using the shared helper and `branchCheckout(branch)`.
  - Run `just check` and `just test`.

## Closes

- [#2722](https://github.com/kixel-ai/quest/issues/2722)
