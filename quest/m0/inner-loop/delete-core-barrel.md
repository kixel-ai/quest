# [M] Delete the packages/core root barrel and switch callers to subpath imports

## Goal

Eliminate the repository's #1 code merge-conflict magnet (`packages/core/src/index.ts`, 172 commits in 90 days and 39 concurrent-PR overlaps in the last 100 PRs) and narrow cross-package rebuild fan-out by removing the `"."` root export from `packages/core/package.json`, deleting `packages/core/src/index.ts`, and migrating all callers to explicit `@kixel-ai/quest-core/<module>` and `@kixel-ai/quest-protocol/<module>` subpath imports.

Non-goals: splitting `packages/core` into separate workspace packages (handled next in [split-core-and-decouple-land-from-cli.md](/quest/m1/conflict-decoupling/split-core-and-decouple-land-from-cli.md)), renaming exported symbols, or changing runtime behavior.

## Plan

Decided 2026-12-25 (maintainer authorization, conflict-magnet audit): ✅ delete `packages/core/src/index.ts` and remove `"."` from `packages/core/package.json`, bringing `packages/core` in line with `packages/protocol` (0 root-barrel imports) and `packages/github` (1 root-barrel import) via an AST codemod (rejected: keeping a sorted barrel; auto-generating `index.ts` on build).

Context:
- `packages/core/package.json` already exports `"./*": "./src/*.ts"` alongside `"."`: `"./src/index.ts"`, yet 179 import statements across `packages/{cli,land,server,github,test-support}`, `scripts/`, and `tests/` import through `"@kixel-ai/quest-core"`, causing every PR that adds, renames, or removes a core export to collide on `packages/core/src/index.ts` and pulling unrelated modules into `tsc` and test dependency graphs.
- Many callers also import `@kixel-ai/quest-protocol` types/parsers indirectly through `packages/core/src/index.ts` re-exports instead of directly from `@kixel-ai/quest-protocol/<module>`.

Implementation:

- **Inventory every re-export in `packages/core/src/index.ts`**:
  - Map each exported value and type in `packages/core/src/index.ts` to its canonical defining module: `@kixel-ai/quest-core/<module>` for modules in `packages/core/src/`, or `@kixel-ai/quest-protocol/<module>` directly for symbols that `packages/core/src/index.ts` only re-exported from `@kixel-ai/quest-protocol` (ensuring each importing package declares `@kixel-ai/quest-protocol` in its `package.json` if it imports it directly).
- **AST-codemod all callers across the workspace**:
  - Write and run a TypeScript AST codemod (not regex text replacement, per `docs/context.md`) that rewrites every `import ... from "@kixel-ai/quest-core"` and `export ... from "@kixel-ai/quest-core"` across `packages/`, `scripts/`, `tests/`, and `test/` into explicit subpath imports (`@kixel-ai/quest-core/<module>` / `@kixel-ai/quest-protocol/<module>`), preserving `type` modifiers and merging imports that resolve to the same subpath.
  - Check `packages/server/scripts/skew.ts` and `packages/server/src/endpoints/` / `packages/server/test/wire/` carefully: verify `server-skew` still passes against the merge base (whose `packages/core` retains `./*` subpath exports, and whose `packages/server/src/endpoints/` modules extract their own base `packages/core` with `src/index.ts`).
- **Delete the barrel and lock in the rule**:
  - Remove `"."`: `"./src/index.ts"` from `packages/core/package.json` and delete `packages/core/src/index.ts`.
  - Clean up the lone root-barrel import of `@kixel-ai/quest-github` if `"."` is unused there as well (or keep scope strictly on `packages/core` if `@kixel-ai/quest-github` has no `"."` export).
  - Run `biome check --write .` to normalize import ordering across touched files.
- **Verification**:
  - Confirm zero remaining imports of bare `"@kixel-ai/quest-core"` anywhere in the repository (`rg 'from ["'\'']@kixel-ai/quest-core["'\'']'`).
  - Run `just check` (including `tsc`, `boundaries`, and `server-skew` against `origin/main`) and `just test`.

## Related

- [Split packages/manifest from core and decouple packages/land from cli](/quest/m1/conflict-decoupling/split-core-and-decouple-land-from-cli.md) - builds directly on explicit subpath imports
