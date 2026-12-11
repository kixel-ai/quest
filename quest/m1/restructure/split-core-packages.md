# [M] Split packages/core into core, github, and protocol and slim root package.json

## Goal

Finish separating `@kixel-ai/quest-core` into three focused workspace packages (`packages/core` for pure quest-tree, merge driver, and `quest.toml` manifest; `packages/github` for GitHub API client and PR readers/writes; `packages/protocol` for all telemetry, CI, queue, and cache wire contracts), flatten `packages/core/src/core/` into `packages/core/src/`, and slim root `package.json` to workspace coordination only with CLI build/bin scripts owned by `packages/cli/package.json`.

Non-goals: keeping backwards-compatible root `package.json` `./core` or `./github` exports (zero downstream repos import them, and `AGENTS.md` skips pre-production shims) or moving `packages/server`, `packages/cache`, or `packages/land` out of `packages/`.

## Plan

Decided 2026-12-11 (maintainer, `/quest-plan`): ✅ split `packages/core` into three packages (`core`, `github`, and Worker-safe `protocol`) all under `packages/`, gated after `retire-cf-worker` and core `slim-quest` deletions (rejected: keeping `core`+`github` in one package; splitting a top-level `services/` folder).

- Keep the package graph strictly one-way (`protocol` <- `core` <- `github` <- `cli`, with zero dependency from `protocol` on `core`, `mdast`, `saxes`, or `smol-toml`):
  - Move zero-dependency shared wire constants (`SIZES`/`Size`/`storedSize`, `TIERS`/`Tier`, `TASK_TIERS`/`TaskTier`, `COMMAND_LIMIT`/`isCommandName`) alongside the remaining pure wire contracts and parsers (`ingest.ts`, `record.ts`, `reviews.ts`, `decisions.ts`, `breakage.ts`, `host-metrics.ts`, `quota.ts`, `alert.ts`, `queue.ts`, `ci.ts`, `query.ts`) into `packages/protocol`, having `packages/core` import those shared constants one-way from `@kixel-ai/quest-protocol`.
  - Keep `caused.ts` (uses `mdast` PR-body section parsing via `review.ts`), `ci-reports.ts` (uses `saxes` JUnit XML parsing), and `command.ts` (`argvName`/`commandName` using `wrappers.ts`) in `packages/core` rather than `packages/protocol`.
- Extract `packages/core/src/github/` into a new workspace package `packages/github` (`@kixel-ai/quest-github`), depending on `@kixel-ai/quest-core` and `@kixel-ai/quest-protocol`.
- Flatten `packages/core/src/core/*` into `packages/core/src/*`, keeping `packages/core` focused on quest markdown parsing, rules, readiness/waiting, edits, 3-way merge (`xdiff`/`merge`/`base-merge`), `init`, and `quest.toml` `manifest`. Drop the two nested Worker-only `tsconfig.json` files (`packages/core/src/core/tsconfig.json`, `packages/core/src/github/tsconfig.json`), since `packages/web` is retired and `packages/protocol` owns the Worker-safe surface.
- Slim root `package.json`: remove duplicated runtime `dependencies` (`mdast-*`, `micromark-*`, `saxes`, `smol-toml`) and root `exports` (`./core`, `./github`); move `bin`, `bundle`, `compile`, and `build` ownership into `packages/cli/package.json` (keeping thin delegating root scripts for `bun run build`/`compile`/`quest`/`check`/`test`).
- Update `scripts/release-plan.sh` (or `scripts/release/release-plan.ts`) `ships` pattern to include `packages/github/(src/|package\.json$)` and remove `packages/server/src/shared/`, and add `"packages/github"` to `roots` in `scripts/release-lock.ts` (or `scripts/release/release-lock.ts`).
- Update `nix/package.nix`, `nix/server.nix`, `packages/land` Nix build (if present), `quest.toml`, `tsconfig.json`, and all workspace imports.
- Verification: `just check`, `just test`, `nix build --no-link .#quest`, and `nix build --no-link .#server` pass.

## Required

- [Extract packages/protocol for shared OIDC, GitHub App auth, crypto, and task-cache contract](/quest/m1/restructure/extract-auth-protocol.md) - establishes `packages/protocol` first
- [Retire the legacy Cloudflare D1/DO Worker and /forge client plumbing](/quest/m0/visibility/retire-cf-worker.md) - deletes `packages/web` so Worker-side wire imports need no throwaway migration
- [Delete unused repo tooling, quest mise, and backwards-compat shims](/quest/m1/slim-quest/delete-unused-tooling.md) - removes `configs.ts` before flattening `packages/core`
- [Slim quest review status attestation, move ingest preflight async, and delete --carry](/quest/m1/slim-quest/slim-review-and-status.md) - removes dual-backend `forge.ts` plumbing before splitting `packages/github`
- [Clean up packages/server post-cutover and move sync-tree out of public CLI](/quest/m1/slim-quest/server-post-cutover-cleanup.md) - detaches `packages/server/src/shared` from the CLI bundle
