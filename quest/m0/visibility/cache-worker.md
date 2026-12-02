# [M] Split stateless B2 caches into a standalone Cloudflare Worker

## Goal

`nix.kixel.quest`, `POST /mbx/credentials`, and `/tasks/{lookup,upload}` run in a small, stateless Cloudflare Worker (`packages/cache`) with zero D1 databases, zero Durable Objects, zero GitHub App membership polling, and zero coupling to `kixel.quest`'s visibility server, preserving Cloudflare Bandwidth Alliance zero egress from Backblaze B2.

Non-goals: storing metrics or lookup rollups in D1, keeping `quest login` OAuth tokens for cache auth, or proxying GitHub API traffic.

## Plan

Decided 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md): ✅ isolate `nix`, `mbx`, and `tasks` into a stateless Cloudflare Worker with static org bearer tokens for private reads and GitHub Actions OIDC for CI writes (rejected: keeping D1 + `quest login` inside the cache Worker).

- Extract `nix.ts`, `narinfo.ts`, `mbx.ts`, `tasks.ts`, `oidc.ts`, and `b2.ts` from `packages/web` into `packages/cache` with its own minimal `wrangler.jsonc` (no `d1_databases`, no `durable_objects`, no `r2_buckets`, no `crons`).
- Authorize private Nix (`nix.kixel.quest/private`) and private task-cache **reads** (`/tasks/lookup`) with **read-only** static per-org bearer token hashes in Worker secrets (constant-time SHA-256 comparison), replacing D1 `record_tokens` + GitHub membership checks so cache reads never fail on GitHub rate limits. Static org bearer tokens are strictly read-only and are rejected (`403`) on `/tasks/upload`; only GitHub Actions OIDC on protected refs (`main`, `nightly`, `release` on `push`/`schedule`) and the dedicated merge-queue outer runner token (`TASKS_RUNNER_TOKEN_SHA256`) may write task-cache passes, preventing workstation cache poisoning.
- Keep GitHub Actions OIDC verification (using repository, owner ID, and visibility claims directly from the signed OIDC JWT plus a static allowlist of orgs and GitHub owner IDs in `wrangler.jsonc` `vars`, with zero D1 `installations` lookup) for CI writes to `nix-public-ci`, `nix-public-release`, `nix-private`, `mbx-public`, and `tasks-*`.
- Preserve `tagGuarded()` for non-`v*` release tags (decided 2026-12-01 in [nix-cache.md](/quest/m0/nix-cache.md)) without D1 `installations`: hold the allowlisted orgs' GitHub App `installation_id` map in `wrangler.jsonc` `vars` (or resolve `GET /repos/{owner}/{name}/installation` with the App JWT and cache it in memory) so `packages/cache` still mints an installation token and verifies repository tag rulesets before allowing non-`v*` pushes.
- Make `/tasks/{lookup,upload}` stateless without D1 `repositories`: key B2 objects by lowercase `<owner>/<repo>/<os>/<arch>/<task>/<crate or ->/<digest>.json` (validated by `packages/core` and restricted to the static org allowlist) in `tasks-public` vs `tasks-private`, updating `TaskLookup` / `TaskUpload` in `packages/core/src/core/task-cache.ts` (pre-production: drop `repositoryId` and accept optional `visibility` on lookup). Anonymous lookups read `tasks-public` only; static org tokens read `tasks-private` only for repositories under their token's org(s) plus `tasks-public` for any allowlisted org; OIDC calls use their signed `claims.repository` and `claims.visibility`; the outer runner (`TASKS_RUNNER_TOKEN_SHA256`) passes verified `visibility` on both lookup and upload.
- Keep existing downstream URLs unbroken by binding Cloudflare Worker routes `nix.kixel.quest/*`, `kixel.quest/mbx/*`, and `kixel.quest/tasks/*` directly to `packages/cache` (with Cloudflare Access Bypass on `/mbx/*` and `/tasks/*`), so `kixel.quest/*` routes to the Cloudflare Tunnel without breaking downstream `https://kixel.quest/mbx/credentials` workflows or CLI task-cache endpoints.
- Optionally fire-and-forget task-cache lookup stats to the visibility ingest endpoint via `waitUntil` (never blocking cache responses on analytics).

Tests: unit and Worker contract tests cover public vs private Nix/task isolation, OIDC JWT org/ref gating without D1, `tagGuarded()` non-`v*` ruleset verification without D1 `installations`, stateless `/tasks/{lookup,upload}` keying and visibility isolation, static org token read-only enforcement (rejecting `/tasks/upload` with `403` while allowing `TASKS_RUNNER_TOKEN_SHA256` and protected OIDC), B2 presigned uploads/refreshes, and zero D1/DO bindings in `packages/cache/wrangler.jsonc`.

## Related

- [Shared Backblaze B2 Nix binary cache](/quest/m0/nix-cache.md) - public/private bucket semantics preserved here
- [Per-org private Nix cache](/quest/m0/nix-private-per-org.md) - extends static per-org token mapping cleanly
- [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) - client pointing at `/tasks/*`
