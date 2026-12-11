# [M] Extract packages/protocol for shared OIDC, GitHub App auth, crypto, and task-cache contract

## Goal

Create a Worker-safe `@kixel-ai/quest-protocol` workspace package owning shared WebCrypto helpers, GitHub App JWT/installation-token auth, a single unified GitHub Actions OIDC verifier, and the task-cache wire/URL contract, deleting `packages/cache/src/shared/` and eliminating `packages/cache`'s dependency on `@kixel-ai/quest-core`.

Non-goals: moving ingest/telemetry wire schemas out of `packages/core` yet (deferred to [split-core-packages.md](/quest/m1/restructure/split-core-packages.md) once `packages/web` is retired) or changing any wire payload, HTTP route, or OIDC audience.

## Plan

Decided 2026-12-11 (maintainer, `/quest-plan`): ✅ extract a Worker-safe `packages/protocol` package under `packages/` in Wave 1 to immediately remove `packages/cache/src/shared/` smuggling and duplicate OIDC/GitHub-App auth code without churning retiring `packages/web` ingest imports (rejected: waiting until after `slim-quest` for all protocol work; moving services out of `packages/`).

- Create `packages/protocol/` (`@kixel-ai/quest-protocol`, `tsconfig.json` with `lib: ["ES2022", "WebWorker"]` and `types: []` so it stays Worker-safe with zero Node imports):
  - Move `packages/cache/src/shared/crypto.ts` and `packages/cache/src/shared/app-key.ts` into `packages/protocol/src/` and delete `packages/cache/src/shared/`.
  - Unify the duplicated GitHub Actions OIDC verifiers from `packages/cache/src/oidc.ts` and `packages/server/src/oidc.ts` into one parameterized verifier (audience, claim parser, JWKS fetch/cache with `KEYS_AGE`/`KEYS_RETRY`/`SKEW`, `Refused` error) in `packages/protocol/src/oidc.ts`.
  - Unify GitHub App installation-token minting/caching and pinned `api.github.com` requests shared by `packages/cache/src/github.ts` and `packages/server/src/shared/github.ts` into `packages/protocol/src/github-app.ts`.
  - Move `packages/core/src/core/parse.ts`, `task-cache.ts`, `unit-name.ts`, and `OIDC_AUDIENCE`/`CI_AUDIENCE` constants into `packages/protocol/src/` so `packages/protocol` is a strict leaf with zero dependency on `packages/core`, plus the task-cache object URL and protected-branch rules currently duplicated via "matches `packages/cache/src/tasks.ts`" comments in `packages/cli/src/task-cache-remote.ts`. Have `packages/core` import `parse.ts`, `task-cache.ts`, and `unit-name.ts` one-way from `@kixel-ai/quest-protocol` (re-exporting from `packages/core/src/core/index.ts` only until `split-core-packages.md`).
- Switch `packages/cache/package.json` from `@kixel-ai/quest-core` to `@kixel-ai/quest-protocol` (dropping `mdast`/`micromark`/`saxes`/`smol-toml` from the cache Worker's dependency graph).
- Update `packages/server/src/shared/github.ts`, `packages/server/src/oidc.ts`, `packages/cli/src/task-cache-remote.ts`, and (if still present before `retire-cf-worker.md`) the two imports in `packages/web/src/{installation,crypto}.ts` to import from `@kixel-ai/quest-protocol`.
- Update `packages/server/scripts/skew.ts` (`extract` to also archive `packages/protocol` when present in the target revision and symlink `node_modules/@kixel-ai/quest-protocol`) and add `"packages/protocol/"` to `quest.toml`'s `[tests.server-skew]` `paths` so base-vs-head wire comparisons always resolve each revision's own protocol parsers.
- Update `scripts/release-plan.sh` (or `scripts/release/release-plan.ts`) `ships` pattern to match `packages/protocol/(src/|package\.json$)` and drop `packages/cache/src/shared/`, and add `"packages/protocol"` to `roots` in `scripts/release-lock.ts` (or `scripts/release/release-lock.ts`).
- Update `RISK.md` `## High` (if still present before `/quest/m1/delete-risk-classification.md`) to add `packages/protocol/src/` covering the OIDC verifier, GitHub App auth, and crypto moved out of `packages/cache/src/`.
- Remove `../packages/cache/src/shared` from `nix/package.nix`, `nix/server.nix`, and `quest.toml`, adding `../packages/protocol` to the Nix workspace sets and `tsc` check.
- Add unit tests for the unified OIDC verifier, GitHub App token caching, and shared task-cache URL builder under `packages/protocol/test/`.
- Verification: `just check`, `just test`, `nix build --no-link .#quest`, and `nix build --no-link .#server` pass.
