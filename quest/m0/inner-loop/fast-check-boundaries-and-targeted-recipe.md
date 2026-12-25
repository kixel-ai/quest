# [S] Add sub-second just fast recipe, pre-filter boundaries, split test tsconfigs, and scope quest.toml diffs

## Goal

Bring targeted edit validation down to sub-second latency via a `just fast [paths...]` recipe, cut `scripts/boundaries.test.ts` from ~937 ms warm (~3.0 s cold) to under 80 ms, keep markdown/test/asset edits out of unrelated typecheck and Nix rebuilds, and scope `quest.toml` diffs per task so editing one `[tests.*]` block no longer invalidates every task in the repository (or any downstream `quest.toml` repo).

Non-goals: introducing `quest.d/*.toml` manifest fragment files (rejected in favor of per-task `quest.toml` diffing to keep one manifest schema across all downstreams), changing public `quest` CLI commands, or weakening boundary or typecheck coverage.

## Plan

Decided 2026-12-25 (maintainer authorization, inner-loop audit): ✅ pair a sub-second `just fast` inner-loop recipe with sound static-check/manifest narrowing (`boundaries.test.ts` pre-filter, test `tsconfig.json` splits, `quest.toml` task-level diffing, and Nix check decoupling) and explicitly reject `quest.d/*.toml` manifest fragments so downstream repositories keep a single `quest.toml` contract (rejected: `quest.d/*.toml` drop-in fragments; skipping `boundaries.test.ts` or `tsc` on local edits).

Implementation:

- **Sub-second targeted inner-loop recipe (`justfile`)**:
  - Add `just fast [paths...]` (defaulting to files modified against `HEAD` / working tree) that runs `biome check` on touched files, incremental `bun run tsc -b` (only when TS/JSON files are touched), and `bun test` on the mapped package/spec test files without booting Nix or unrelated packages. Keep `just check` and `just test` as the authoritative gate checks before PR handoff.
- **Sound pre-filter in `scripts/boundaries.test.ts`**:
  - Before invoking `typescript/unstable/async` (`tsgo` IPC across all 450+ workspace files), scan each source file for any `../` substring (since every relative import that can leave `<group>/<name>/` must contain `..`, and only files whose `../` depth can reach above their package directory can ever escape).
  - Pass only candidate files to the TypeScript AST parser `escapes()`, while keeping the exact AST verification so string literals/comments never false-positive and type-only imports/re-exports/dynamic imports never false-negative. Keep unit tests proving the pre-filter matches full-tree parsing on every edge case.
- **Narrow `tsconfig.json` project graphs and `quest.toml` task paths**:
  - Split `packages/{cli,land,server}/test/tsconfig.json` out of each library's `tsconfig.json` (matching the pattern `packages/{core,github,protocol}` already use) and move `assets/prices/*.json` (2.5 MB `models.json`) out of `packages/cli`'s library declaration emit where possible so editing a test file never invalidates downstream library `.d.ts` builds.
  - Exclude `packages/cli/assets/**/*.md` from `[tests.tsc]` and `[tests.boundaries]` in `quest.toml`.
  - Split `.#checks.$(nix config show system).quest` out of `[tests.package-cli]` into its own `[tests.package-quest]` task keeping the CLI build inputs it executes (`packages/{protocol,cli,core,github}/`, `nix/package.nix`, `nix/lock.nix`, `tsconfig.json`, `package.json`, `bun.lock`) alongside `quest/`, `nix/mk-flake.nix`, `flake.{nix,lock}`, and remove `quest/` from `[tests.package-cli]` so editing `quest/*.md` runs only `.#checks.*.quest` without triggering `.#quest-land`, `.#checks.*.package`, or `.#checks.*.bun-version`, while CLI edits still re-verify `.#checks.*.quest` inside the Nix sandbox.
  - Narrow `[tests.test-scripts]` paths in `quest.toml` from blanket `packages/cli/` to the exact source directories/files that `scripts/*.test.ts` actually import.
- **Per-task `quest.toml` diffing in `packages/core/src/manifest.ts` and `packages/cli/src/ci/test.ts`**:
  - Replace both blanket `path === MANIFEST_FILE` invalidation sites — task selection in `pickTasks()` (`packages/core/src/manifest.ts:983-987`, the primary site) and workspace unit expansion (`wide` in `packages/cli/src/ci/test.ts:712`) — with one shared structural manifest-diff helper comparing `quest.toml` against the base commit:
    - Changes under `[repo]` (or unparseable/missing base `quest.toml`) still select everything (`everything = true` / `wide = true`).
    - Adding, removing, or modifying `[tests.<name>]` or `[setup.<name>]` marks only that task (and any tasks transitively depending on it via `after`) as changed, leaving unrelated tasks unselected and cache-eligible.
  - Update `packages/core/test/manifest.test.ts` and `packages/cli/test/test.test.ts` to cover `[repo]` wide invalidation, single-task edits, `after` transitive propagation, and deleted/new tasks.
- **Verification**:
  - Confirm `scripts/boundaries.test.ts` drops below 80 ms warm, `just fast` validates a single edited file in under 1 s, editing a `quest/` file no longer selects `package-cli` Nix builds, and `just check && just test` pass cleanly.
