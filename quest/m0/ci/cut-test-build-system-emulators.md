# [M] Cut build-system emulators from quest test back to coarse fail-closed hashing

## Goal

Shrink `packages/cli/src/ci/` back to `VISION.md`'s lean-runner boundary by cutting the hand-rolled JS/TS lexer and static resolver (`#3046`/`#3093`), Cargo linker-flag/include emulator, and 28-key `mise` settings allowlist, replacing them with coarse, fail-closed package/config hashing that never produces false cache hits.

Non-goals: removing `quest test` task caching, removing `cargo metadata --locked` per-crate closure hashing, removing `#3042`'s Nix dev-shell lock-herd/worktree-poisoning fixes, or splitting remaining monoliths (deferred to `/quest/m1/cli-redesign/split-ci-test-and-manifest-monoliths.md`).

## Plan

Decided 2027-01-01 (maintainer, `/quest-plan` after 2027-01-01 PR audit showing `packages/cli/src/ci/` at 7,365 LOC with five toolchain emulators and a live `undeclaredPath` root false-hit hole): ✅ cut `#3046` + `#3093`'s JS/TS, Cargo flag/include, and `mise` allowlist emulators back to coarse fail-closed package/config hashing, override the CI epic's prior Cargo `include` traversal rule in favor of marking `include`-using Cargo configs `uncached`, and pause open PR `#3100` until this cut lands (rejected: keeping `#3046`'s static analyzers and only patching `undeclaredPath`).

- **JS workspace hashing (`packages/cli/src/ci/js-source.ts`, `js-resolve.ts`, `js-workspace.ts`, `quest.toml`):**
  - Delete `packages/cli/src/ci/js-source.ts` (461 LOC custom JS/TS lexer and symbolic path evaluator) and `packages/cli/src/ci/js-resolve.ts` (240 LOC custom `tsconfig`/`jsconfig`/`#imports` resolver), along with the static `scan`/`walk`/`undeclaredPath` machinery in `js-workspace.ts` (which also closes the `under === ""` root false-hit bug at `js-workspace.ts:615-640`).
  - Make the **coarse whole-workspace key** (every tracked file the task's `inputs` could read, or `uncached`) the safe default for JS workspace tasks so deleting the static scanner can never cause silent false cache hits on out-of-package file reads.
  - Allow package-scoped JS unit keys (`package.json` dependency closure + `bun.lock` + root/package config files + explicit `inputs`/`unit_inputs`) only through an explicit per-task opt-in in `quest.toml`, and in the same PR audit and declare `kixel-ai/quest`'s own out-of-package test reads (`docs/context.md`, `justfile`, `nix/*.sh`, etc.) in `[tests.test-packages.unit_inputs]` (or leave `test-packages` on the coarse key) with a test verifying changes to those files invalidate `@kixel-ai/quest-cli`.
  - Delete the JS static-analysis tests and `scripts/bench/js-workspace-bench.ts` (if only benchmarking the deleted scanner), keeping unit/workspace cache soundness tests for coarse and opt-in package hashing.
- **Cargo config hashing (`packages/cli/src/ci/cargo-cache.ts`):**
  - Remove the custom Cargo `include` graph walker (`cargoFile`, `MAX_INCLUDE_DEPTH`), hardcoded `OPERAND_FREE_LINKER_SWITCHES`, and heuristic `operands()` / `cargoConfigInputs()` linker-flag path guessing.
  - Hash `.cargo/config` and `.cargo/config.toml` directly, and fail closed to `uncached` whenever an active Cargo config sets:
    1. `include` (overriding the prior Cargo `include` traversal rule in `/quest/m0/ci/README.md`),
    2. any path-valued config key resolving inside the checkout (`linker`, `runner`, `rustc-wrapper`, `rustc-workspace-wrapper`, `cainfo`, target-spec JSON, `[patch]`/`paths`, replacing `configPaths()`'s file hashing with fail-closed `uncached`), or
    3. any raw `rustflags`/`rustdocflags` string containing path or response-file markers (`/`, `\`, `.`, `@`) checked directly on the flag strings without `operands()` or `OPERAND_FREE_LINKER_SWITCHES`.
- **Mise caching (`packages/cli/src/ci/mise-problem.ts`, `mise.ts`):**
  - Delete the brittle 28-key `mise` settings allowlist in `mise-problem.ts`, while keeping a short fail-closed check that leaves a `mise` task `uncached` when `mise.lock` is missing, locking is disabled, or `mise.toml` uses `[env]`, Jinja templates (`{{`), `system`/`path:` host tools, `postinstall`/`virtualenv`, or backends `mise.lock` does not checksum.
  - Otherwise fingerprint `mise` tasks directly from `mise.toml` + `mise.lock` + `mise --version` (plus `rust-toolchain.toml` if present).
- **Docs & verification:**
  - Update `docs/caching.md` to reflect the simplified coarse fail-closed rules and delete documentation of the removed static analyzers.
  - Report exact before/after `packages/cli/src/ci/` production LOC in `## Validation`.
  - Record `#3046` and `#3093` in `## Caused by` (`medium` severity — build-system clone bloat and `undeclaredPath` root false-hit hole).
  - Run `just gate`.

## Related

- [Decompose ci/test.ts, shell-cache.ts, and core/manifest.ts into pure testable cores](/quest/m1/cli-redesign/split-ci-test-and-manifest-monoliths.md) - open PR #3100 waits for this emulator cut first
