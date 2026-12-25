# [S] Isolate JS workspace test entry files from dependent digests

## Goal

Editing a package's test entry files reruns only that package, while shared test helpers still reach dependents.

Non-goals: changing non-JS workspaces or excluding shared test helpers imported by other workspace packages.

## Plan

Decided 2026-12-24 (triage): ✅ Exclude a package's own `*.test.*` entry files from dependents' digests and outside-read scans while keeping shared test helpers, declared fixture globs, and inherited `unit_inputs` reachable (rejected: excluding only files no dependent names; moving shared helpers into `packages/test-support`).

- In `packages/cli/src/ci/js-workspace.ts` (`:371-390`, `:409-418`), treat `*.test.*` files like `bench/` in both package digests and the scan of outside files they read (`shared` vs `local`), so editing a package's test entrypoints does not invalidate dependents or pull test-only outside reads into dependents' closures.
- Preserve helpers that dependents import (such as `packages/core/test/git-history.ts`, `packages/cli/test/fixture`, and `packages/server/test/seed`), declared fixture globs, and inherited `unit_inputs` (`quest.toml:170-181`) so consumer selection and digest filtering agree: always exclude another package's own `*.test.*` entry files from dependents' package digests and outside-read scans, with explicit declared fixture globs and `unit_inputs` as the only exceptions.
- In `packages/cli/src/ci/task-cache.ts` (`:1466-1476`), extend `reads()` beyond whole-directory matching to file-level matching so `local` test entry files stay scoped to their owning package without hiding sibling test helpers in the same directory from dependents that import or match them.
- Update `docs/caching.md` (`:239`, `:262-270`) to document `*.test.*` scoping alongside `bench/`, and note the one-time downstream JS task-cache key change for packages with workspace dependencies.
- Verification: unit and warm-cache tests covering add, edit, delete, and rename of `*.test.*` files (rerunning only the owning package), transitive shared helper imports (still rerunning dependents), declared fixture/`unit_inputs` globs, and `--explain-key` output.

## Closes

- [#2400](https://github.com/kixel-ai/quest/issues/2400)
