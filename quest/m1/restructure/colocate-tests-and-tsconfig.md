# [M] Extract packages/test-support, co-locate package tests, and consolidate tsconfig project references

## Goal

Extract shared test utilities and fakes into a private `@kixel-ai/quest-test-support` workspace package, move root `test/*.test.ts` files into their owning packages (`packages/{core,github,protocol,cli,server}/test/`) so `quest test`'s `workspace = "js"` runs and caches every package independently, and consolidate all `tsconfig.json` files into TypeScript project references (`tsc -b`) with zero cross-package source includes.

Non-goals: dropping `packages/cache`'s `@cloudflare/vitest-plugin` Worker integration suite or changing live test behavior (`test/live/` stays a dedicated `QUEST_LIVE=1` suite).

## Plan

Decided 2026-12-11 (maintainer, `/quest-plan`): ✅ extract `packages/test-support`, co-locate package tests under each package for `workspace = "js"` caching, and consolidate `tsconfig.json` into project references (rejected: keeping tests in flat root `test/`).

- Create private workspace package `packages/test-support/` (`@kixel-ai/quest-test-support`) containing strictly package-neutral leaf helpers with zero workspace dependencies (`budget.ts`, `bun-test.d.ts`, `github.ts`, `home.ts`, `preload.ts`, `state.ts`, `stubs.ts`, `teardown.ts`, `temp.ts`) and update `bunfig.toml`'s `[test] preload` to reference it. Keep CLI-dependent helpers (`fixture.ts`, `kixel-fakes.ts`, `scopes.ts`, `gate-entry.ts`, `review-*.ts`, `wait-fakes.ts`) in `packages/cli/test/`, `git-history.ts` in `packages/core/test/`, and `status-fakes.ts` in `packages/github/test/` so `test-support` never depends on `cli`, `core`, or `github`.
- Co-locate unit tests into each owning package's `test/` directory (`packages/core/test/`, `packages/github/test/`, `packages/protocol/test/`, `packages/cli/test/`, and move `test/server-migrations.test.ts` into `packages/server/test/`), updating `.github/workflows/gate-macos.yml` to select `packages/cli/test/gate.test.ts`.
- Decouple `packages/server/test/`: move cross-package CLI-to-server integration tests (`e2e.test.ts`, `ingest.test.ts`, `writers.test.ts`, `schema.test.ts`) into a dedicated `tests/e2e/` integration suite so `packages/server/tsconfig.json` drops its `../cli/src` and `../core/src` includes.
- Keep `packages/cache`'s pure unit tests (narinfo, tags, auth, B2 signing) runnable under `bun test` while isolating `@cloudflare/vitest-plugin` strictly to its Worker integration test.
- Consolidate TypeScript configuration into project references (`composite: true` in each package `tsconfig.json`, root `tsconfig.json` referencing all workspace packages, preserving `packages/protocol`'s Worker-safe `types: []` and `packages/cache`'s Cloudflare types), replacing the 5 separate `tsc` checks in `quest.toml` and `package.json` with `tsc -b`.
- Enable `workspace = "js"` coverage for all packages in `quest.toml`'s `[tests.test-packages]` (removing `@kixel-ai/quest-cli` and `@kixel-ai/quest-core` from `exclude_units`) and retire the redundant manual `paths = [...]` sprawl in root `[tests.test]` and `[tests.tsc*]`.
- Verification: `just check`, `just test`, and `nix flake check` pass.

## Required

- [Organize packages/cli into domain modules, split review.ts and main.ts, and move assets/](/quest/m1/restructure/cli-modules-and-assets.md) - settles `packages/cli` module layout before co-locating its tests and finalizing project references
