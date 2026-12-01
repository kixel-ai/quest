# [M] Split stateless B2 caches into a standalone Cloudflare Worker

## Goal

`nix.kixel.quest`, `POST /mbx/credentials`, and `/tasks/{lookup,upload}` run in a small, stateless Cloudflare Worker (`packages/cache`) with zero D1 databases, zero Durable Objects, zero GitHub App membership polling, and zero coupling to `kixel.quest`'s visibility server, preserving Cloudflare Bandwidth Alliance zero egress from Backblaze B2.

Non-goals: storing metrics or lookup rollups in D1, keeping `quest login` OAuth tokens for cache auth, or proxying GitHub API traffic.

## Plan

Decided 2026-12-01 in the [visibility epic](/quest/m0/visibility/README.md): ✅ isolate `nix`, `mbx`, and `tasks` into a stateless Cloudflare Worker with static org bearer tokens for private reads and GitHub Actions OIDC for CI writes (rejected: keeping D1 + `quest login` inside the cache Worker).

- Extract `nix.ts`, `narinfo.ts`, `mbx.ts`, `tasks.ts`, `oidc.ts`, and `b2.ts` from `packages/web` into `packages/cache` with its own minimal `wrangler.jsonc` (no `d1_databases`, no `durable_objects`, no `r2_buckets`, no `crons`).
- Authorize private Nix (`nix.kixel.quest/private`) and private task-cache reads/writes with static org/runner bearer token hashes in Worker secrets (constant-time SHA-256 comparison), replacing D1 `record_tokens` + GitHub membership checks so cache reads never fail on GitHub rate limits.
- Keep GitHub Actions OIDC verification (using repository visibility/org claims directly from the signed OIDC JWT plus an allowlisted org list in `vars`, no D1 `installations` lookup) for CI writes to `nix-public-ci`, `nix-public-release`, `nix-private`, `mbx-public`, and `tasks-*`.
- Keep `nix.kixel.quest` cache routes and move `/mbx/credentials` and `/tasks/*` onto `cache.kixel.quest` (or `nix.kixel.quest` during transition) so `kixel.quest` can point at the Cloudflare Tunnel cleanly.
- Optionally fire-and-forget task-cache lookup stats to the visibility ingest endpoint via `waitUntil` (never blocking cache responses on analytics).

Tests: unit and Worker contract tests cover public vs private Nix/task isolation, OIDC JWT org/ref gating without D1, static token verification, B2 presigned uploads/refreshes, and zero D1/DO bindings in `packages/cache/wrangler.jsonc`.

## Related

- [Shared Backblaze B2 Nix binary cache](/quest/m0/nix-cache.md) - public/private bucket semantics preserved here
- [Per-org private Nix cache](/quest/m0/nix-private-per-org.md) - extends static per-org token mapping cleanly
- [Share task results across hosts](/quest/m0/ci/task-cache-remote.md) - client pointing at `/tasks/*`
