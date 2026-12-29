# [S] Clean lifecycle-bin artifacts, singleflight Nix dev-shell captures, and cut redundant Nix/script work

## Goal

Reduce per-worktree disk bloat, Nix flake evaluation contention across concurrent agents, and unnecessary test triggers during `just check` / `just test`:

1. **Clean up the 107 MiB `dist/quest` binary after `[tests.lifecycle-bin]` (`quest.toml`)**: compile into a fixed `dist/lifecycle` directory that is removed both before compiling and on exit so agent worktrees neither keep a 107 MiB binary on disk nor accumulate multiple binaries after `SIGKILL`.
2. **Safely prune stale packages in `nix/node-modules-hook.sh`**: when `bun.lock` changes in a long-lived checkout, move `node_modules` aside before reinstalling and restore it on failure (or delete it on success) so checkouts never accumulate hundreds of MiB of deleted packages and never break on an offline install failure.
3. **Singleflight cold Nix dev-shell resolution & capture across processes (`packages/cli/src/ci/task-cache.ts`)**: coordinate cold `cachedDevShell` and `cachedShellDelta` misses under a per-key lock with a cold-shell timeout and unlocked fallback so N concurrent agents starting after a `flake.lock` bump run one Nix evaluation/capture instead of `N × 2` concurrent evaluations, without failing waiters during slow downloads.
4. **Drop `devShells.format` and reduce Nix eval contention (`flake.nix`, `quest.toml`)**: split `[tests.format]` into `format-js` (`dev_shell = "js"`, Biome) and `format-scripts` (`dev_shell = "lint"`, `shfmt` + `nixfmt`) so `devShells.format` can be deleted from `flake.nix` and `[repo] cache`; pass `--no-eval-cache` to the parallel `package-*` `nix build` tasks in `quest.toml` to avoid concurrent Nix eval-cache SQLite lock contention.
5. **Split standalone script tests from CLI-dependent script tests (`quest.toml`)**: separate truly standalone script tests (`scripts/release/`, `fast`, `nix-cache`, `queue-build`, `setup-mbx`) from CLI/core-importing script tests (`scripts/nightly/`, `scripts/records/`, `ci-alert`, `audit-messages`, `demo`, `mise-pins`) so ordinary CLI edits do not re-run unrelated release/workflow script tests while every CLI-importing script test stays covered.

Non-goals: altering `nix/mk-flake.nix`'s public API, changing `packages/cache`'s separate `bun.lock` layout, or caching `server-skew` baseline extractions (unmeasured and relies on checkout-enclosed `node_modules` resolution).

## Plan

Verified during a read-only resource and concurrency audit on 2026-12-28:

- `/home/kixelated/work/quest/.worktrees/iterate-2893/dist/quest` measured **107 MiB** (growing a `67 MiB` worktree to `182 MiB`) because `[tests.lifecycle-bin]` runs `bun run compile` and never removes `dist/quest`.
- `/home/kixelated/work/quest/node_modules` measured **632 MiB** (vs. `50 MiB` in a fresh worktree), holding ~580 MiB of deleted dependencies (`@cloudflare`, `@biomejs`, `cloudflare`, `@rolldown`, `@img`, `@tailwindcss`, `prettier`, `@moq`) because `nix/node-modules-hook.sh` only checks `cmp -s bun.lock node_modules/.quest-bun.lock` and never cleans stale packages on lockfile changes.
- `packages/cli/src/ci/test.ts` runs `Promise.all` across all required dev shells (`format`, `js`, `lint`, `test`, `server`, `cache`); on a cold miss, each `cachedDevShell` runs two Nix flake evaluations (repo + temp `path:` copy) with no cross-process lock. Meanwhile `quest.toml` runs four parallel `package-*` `nix build` tasks without `--no-eval-cache` (even though `packages/cli/src/ci/cache-push.ts` documents that parallel Nix builds contend on the flake eval cache), and `devShells.format` duplicates tools already present in `devShells.js` (`biome`) and `devShells.lint` (`shfmt`, `nixfmt`).
- `[tests.test-scripts]` lists `packages/{cli,core,github,protocol}/src/` in `paths`, causing every CLI source edit to run standalone release/workflow script tests (`scripts/release/`, `fast.test.ts`, `nix-cache.test.ts`, `queue-build.test.ts`, `setup-mbx.test.ts`) alongside the CLI/core-dependent ones (`scripts/nightly/`, `scripts/records/`, `ci-alert.test.ts`, `audit-messages.test.ts`, `demo.test.ts`, `mise-pins.test.ts`).

Implementation details:

- **`quest.toml` (`[tests.lifecycle-bin]`, `[tests.format-*]`, `[tests.package-*]`, `[tests.test-scripts*]`):**
  - In `[tests.lifecycle-bin]`, use a fixed ignored directory `stage="$PWD/dist/lifecycle"`: run `rm -rf "$stage" && mkdir -p "$stage"` before compiling and `trap 'rm -rf "$stage"' EXIT` so even a `SIGKILL`ed run leaves at most one directory that the next run immediately cleans. Compile inside `$stage` (`--outfile "$stage/quest"`) so Bun's `.*.bun-build` staging file stays inside `dist/`, then run `lifecycle-check.sh "$stage/quest" dev`.
  - Replace `[tests.format]` with `[tests.format-js]` (`dev_shell = "js"`, `biome check --error-on-warnings .`) and `[tests.format-scripts]` (`dev_shell = "lint"`, `shfmt -d` and `nixfmt --check`), and delete `devShells.format` from `flake.nix` and `quest.toml` `[repo] cache`.
  - Add `--no-eval-cache` to the `nix build` commands in `[tests.package-cli]`, `[tests.package-quest]`, `[tests.package-server]`, and `[tests.package-mk-flake]`.
  - Split `[tests.test-scripts]` into:
    - `[tests.test-scripts-cli]`: runs `scripts/nightly/`, `scripts/records/`, `scripts/ci-alert.test.ts`, `scripts/audit-messages.test.ts`, `scripts/demo.test.ts`, and `scripts/mise-pins.test.ts`, keeping `packages/{cli,core,github,protocol}/src/`, `packages/cli/assets/`, `packages/cli/test/fixture.ts`, `packages/land/src/land-checks.ts`, `design/demo.svg`, `examples/export/`, `mise.toml`, `mise.lock`, and `.github/workflows/` in `paths`.
    - `[tests.test-scripts]`: runs the remaining standalone script tests (`scripts/release/`, `scripts/fast.test.ts`, `scripts/nix-cache.test.ts`, `scripts/queue-build.test.ts`, `scripts/setup-mbx.test.ts`) with only their own scripts/workflows/actions paths (no `packages/{cli,core,github,protocol}/src/`).
- **`nix/node-modules-hook.sh`:**
  - Under `.tmp/node-modules.lock` when `bun.lock` differs from `node_modules/.quest-bun.lock`, move any existing `node_modules` aside to `.tmp/node_modules.old` (removing any leftover `.tmp/node_modules.old` first), run `bun install --frozen-lockfile --offline || bun install --frozen-lockfile`, and if installation succeeds remove `.tmp/node_modules.old`; if installation fails or `node_modules/commander` is missing, move `.tmp/node_modules.old` back to `node_modules` so the checkout stays usable offline.
- **`packages/cli/src/ci/task-cache.ts` (`cachedDevShell` and `cachedShellDelta`):**
  - Wrap cold-miss evaluation/capture in a per-key directory lock (reusing `waiting` + `acquire`/`unlock` from `packages/cli/src/sys/state-io.ts`) with an explicit cold-shell timeout (e.g., `timeoutMs: 5 * 60_000`, well above `LOCK_TIMEOUT_MS = 30s`) and re-check the cache immediately after acquiring the lock. If waiting on the lock times out, fall back cleanly to an unlocked evaluation/capture instead of failing `quest test`.
- **Verification:**
  - Add unit tests for `cachedDevShell`/`cachedShellDelta` singleflight reuse under concurrent misses AND unlocked fallback when the lock wait times out, plus a test for `nix/node-modules-hook.sh` covering both stale-package cleanup on success and `node_modules` restoration on offline failure.
  - Run `just check` and `just test`.

## Related

- [Move local task and dev-shell caches to sqliteCache and prune bloated local state](/quest/m0/ci/sqlite-task-cache-and-state-pruning.md) - moves `dev-shell-drv` and `dev-shell-env` to `sqliteCache`
