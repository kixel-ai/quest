# [M] Accept explicit workspace units and per-unit inputs in quest test

## Goal

Add repeatable `--unit <name>` (with explicit empty-set support) to `quest test` and declarative per-unit extra `inputs` in `quest.toml` so repositories with custom path/crate routers (such as `moq-dev/moq.pro`) can delegate explicit crate/package selections and crate-specific non-source inputs to `quest test` without falling back to all-members or duplicating task definitions.

Non-goals: changing Cargo's complete-batch cache key (`digest([batchDigest, crate])` from `#1769`), changing default diff-based selection when `--unit` is omitted, or accepting arbitrary ad-hoc input paths on the CLI.

## Plan

Decided 2026-12-10 (maintainer, `/quest-import` of [#1782](https://github.com/kixel-ai/quest/issues/1782)):

- ✅ Add both repeatable `--unit <name>` (including an explicit empty selection) on `quest test` AND declarative per-unit extra `inputs` in `quest.toml` so `moq-dev/moq.pro` can adopt `quest test` cleanly in `m0` (rejected: CLI `--unit` only without per-unit `quest.toml` inputs; closing and waiting).

Amended 2026-12-11 (maintainer, `/quest-import` of [#1818](https://github.com/kixel-ai/quest/issues/1818)):

- ✅ Keep `js-workspace.ts`'s default rule (follow a package's direct `devDependencies` and only runtime edges behind them) and cover transitive workspace dev-dependency builds such as `moq-doc` -> `moq-doc-api` -> `@moq/*` through `[tests.<name>.unit_inputs]` here rather than traversing all workspace `devDependencies` by default (rejected: traversing workspace `devDependencies` transitively by default; closing and keeping `moq-dev/moq`'s separate coarse doc task).

Implementation design (`packages/core/src/core/manifest.ts`, `packages/cli/src/main.ts`, `packages/cli/src/test.ts`, `packages/cli/src/task-cache.ts`, `packages/cli/src/js-workspace.ts`, `README.md`):

1. **Explicit `--unit <name>` selection in `quest test` (`main.ts`, `test.ts`):**
   - Accept repeatable `--unit <name>` (plus an explicit empty selection such as `--unit ""` or `--units-empty`; pick one unambiguous spelling and fail loud on unknown unit names or when combined with `--all` or non-workspace tasks without a clear contract).
   - When `--unit` is supplied, skip git-diff unit discovery for the selected workspace task(s) and run exactly the requested units (exiting 0 with "no unit to run" when the explicit set is empty), preserving Cargo's complete-batch cache key over the requested unit set.
2. **Declarative per-unit `inputs` in `quest.toml` (`manifest.ts`, `task-cache.ts`, `js-workspace.ts`, `test.ts`):**
   - Support an optional `unit_inputs` table on workspace tasks (`[tests.<name>.unit_inputs]`, mapping `<unit>` to a list of repo-relative path patterns) validated against `workspace` presence (reject `unit_inputs` on non-workspace tasks and reject unknown unit names at workspace resolution time).
   - Fold each unit's declared `unit_inputs` into both task/diff selection (`manifest.ts` and `unitSelected`) and that unit's cache digest (alongside task-wide `inputs`). For `workspace = "js"`, editing a package-specific fixture/schema invalidates only that package and its dependents even on `--all` runs; when a JS unit's `unit_inputs` matches files owned by other workspace packages (such as `moq-doc` reading `@moq/*` sources through `moq-doc-api`), also include those reached workspace packages' runtime lockfile resolutions in the unit's digest (or cover applicable lock inputs) so editing either a library source or a locked resolution used by the doc build invalidates the doc unit while unrelated packages still replay. For `workspace = "cargo"`, diff-scoped selection runs only affected crates and their dependents, while `--all` Cargo batches continue to invalidate together under `#1769`'s complete-batch key.
3. **Verification:**
   - Unit tests in `test/manifest.test.ts`, `test/js-workspace.test.ts`, and `test/test.test.ts` covering repeatable `--unit`, explicit empty set, unknown unit refusal, per-unit `unit_inputs` selection (for both JS and Cargo), per-package cache invalidation isolation for `workspace = "js"`, a `doc -> doc-api -> library` dev-dependency chain (with a negative control reproducing the old stale hit without `unit_inputs`, verifying that editing the library source or its locked resolution reruns the doc unit while an unrelated package replays), and Cargo complete-batch key preservation on `--all` runs.
   - Document `--unit` and `unit_inputs` in `README.md`.

## Closes

- [#1782](https://github.com/kixel-ai/quest/issues/1782)
- [#1818](https://github.com/kixel-ai/quest/issues/1818)
