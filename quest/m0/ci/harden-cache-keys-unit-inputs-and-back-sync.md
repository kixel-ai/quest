# [M] Harden Cargo cache keys, unit_inputs, test-* cycles, and back-sync

## Goal

Fix the fail-open cache regression and leftover dead code from `#3115`, eliminate manual `unit_inputs` brittleness from `#3137` (closing `#3139`), clean up `#3100`'s 30 type-only module cycles, and close `#3138`'s release-lookup overhead and back-sync race gaps.

Non-goals: re-introducing build-system emulators cut in `#3115`, or redesigning promotion preview attestations onto GitHub check runs (keep current PR-body preview contract unless a separate quest changes it).

## Plan

Decided 2027-01-02 (maintainer, `/quest-plan` PR audit): ✅ batch the `#3115`/`#3100`/`#3137`/`#3138` CI, caching, and back-sync hardening fixes into one cohesive `m0/ci` quest.

- **Restore fail-closed Cargo flag caching & prune `#3115` remnants (`cargo-cache.ts`, `test-keys.ts`, `js-workspace.ts`, `docs/caching.md`):**
  - Replace the fail-open denylist `/[\\/.@]/` in `packages/cli/src/ci/cargo-cache.ts:140-146` (`pathLikeFlag`) with an explicit fail-closed allowlist of known non-path compiler flags (or fail closed to uncached on any non-empty `rustflags`/`rustdocflags`/`rustc-flags`/`rustc-cdylib-link-arg`), preventing false cache hits on bare relative arguments like `["-L", "libs"]` or `["--sysroot", "sysroot"]`. Run the exact same fail-closed check over every keyed Cargo flag/path environment variable—including `RUSTFLAGS`, `RUSTDOCFLAGS`, `CARGO_ENCODED_*`, `CARGO_BUILD_RUSTFLAGS`, `CARGO_BUILD_RUSTDOCFLAGS`, and `CARGO_TARGET_<triple>_RUSTFLAGS` (`KEYED_PREFIXES` in `packages/cli/src/ci/test-runtime.ts:43-65`)—from the caller environment, the dev shell, and task `environment`, which currently key those variables by text alone.
  - Delete unreachable entries in `CARGO_PATH_KEYS` (`cargo-cache.ts:15-37,145-156`) and the impossible `key === "[patch]" || key === "[paths]"` check (`:147`), trim redundant `bun.lock` re-parsing in `test-keys.ts:278-292` / duplicate matching in `js-workspace.ts`, and remove the stale percent-encoding sentence from `docs/caching.md:234`.
- **Eliminate `unit_inputs` brittleness & fix `#3139` (`scripts/test.ts`, `quest.toml`, `packages/cli/test/`):**
  - Stop `scripts/test.ts:43` from calling `readdirSync("packages/server/test")` when scoped to `packages/cli/` or `packages/land/`, removing `"packages/server/test/"` from `@kixel-ai/quest-cli` `unit_inputs` (`quest.toml:267`) so server-test edits stop invalidating CLI and land suites (`#3139`).
  - Prevent `[tests.test-server-packages]` (`quest.toml:269-287`) from running the ClickHouse server + e2e suite on `quest/`-only or docs-only PRs: because `unit_scope` defaults to `"coarse"` (`js-workspace.ts:268`, `task-cache.ts:252`), adding `paths` alone has no effect—set `unit_scope = "package"` after declaring every file outside their packages that the server and e2e suites read (or add explicit `exclude` patterns for `quest/` and docs) and prove with a test that a `quest/`-only edit skips `test-server-packages`.
  - Give `@kixel-ai/quest-land` its own explicit `scripts/test.ts` input (or put `scripts/test.ts` in task-level `inputs` for `test-packages`) instead of relying on transitive inheritance from `@kixel-ai/quest-cli`.
  - Move remaining repo-root-reading tests out of `packages/cli/test/` (`skills.test.ts` root `VISION.md`/stub checks, `justfile.test.ts`, real-root `quest.toml`/`mise.toml`/`nix/*` tests) into `scripts/` so `@kixel-ai/quest-cli` needs zero manual repo-root `unit_inputs`—or add a mechanical test that fails when any `unit_scope = "package"` test reads a repo-root file outside its declared `unit_inputs`.
- **Break the 30 type-only cycles in `packages/cli/src/ci/test-*.ts` (`#3100`):**
  - Extract shared types (`TestOptions`, `TestIO`, `Unit`, `CachePolicy`, `Workspaces`) into a leaf `packages/cli/src/ci/test-types.ts` (matching `manifest-types.ts`) so `test-*.ts` forms a clean acyclic DAG.
- **Harden `#3138` release lookup and back-sync (`releases.ts`, `back-sync.ts`, `sync.ts`, `back-sync.yml`):**
  - In `packages/github/src/releases.ts:3-22`, query `GET releases/latest` first and only fall back to bounded `releases?per_page=100` pagination on 404 (halving REST calls and payload size on versioned repos).
  - In `scripts/nightly/back-sync.ts` and `sync.ts`: refetch `quest-sync/*` once on checkout-to-API skew (`"Sync PR and branch disagree"`), treat post-loop HTTP 422 "already merged/no diff" as a clean no-op, bound the `main`-chase `for (;;)` loop, and document `workflows: write` in `.github/workflows/back-sync.yml:12` (keeping `main`/`stable` as the documented reusable-workflow contract alongside `promote.ts`).
- **Verification:**
  - Add tests for bare relative `rustflags` failing closed in Cargo config, `RUSTFLAGS='-L libs'`, and `CARGO_TARGET_<triple>_RUSTFLAGS='-L libs'` (`cargo-cache.test.ts`), scoped `scripts/test.ts` not scanning `packages/server/test` (`#3139`), `quest/`-only edits skipping `test-server-packages`, `releases/latest`-first ordering (`releases.test.ts`), and `back-sync.ts` skew refetch + 422 no-op (`back-sync.test.ts`).
  - Run `just gate`.

## Closes

- [kixel-ai/quest#3139](https://github.com/kixel-ai/quest/issues/3139) - Avoid selecting CLI and land for edits to server tests
