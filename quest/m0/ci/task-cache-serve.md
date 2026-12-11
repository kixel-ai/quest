# [M] Serve the loopback and tailnet HTTP task cache via quest cache serve

## Goal

Add a standalone, always-on `quest cache serve` subcommand to the `quest` CLI serving `POST /tasks/lookup`, `POST /tasks/upload`, and a new `GET /tasks/pass/<visibility>/<key>` pass-download route, so workstations and CI/land hosts can deploy a fast loopback/tailnet task cache immediately in `m0` without waiting on a host daemon or maintaining a separate server binary.

Non-goals: deploying systemd units or Tailscale exposure (owned by host configuration), changing the `/tasks/lookup` or `/tasks/upload` JSON wire schemas or client parser (client `http://` pass-URL handling is owned by [Support fast tailnet and loopback HTTP backend for quest test remote task cache](/quest/m0/task-cache-tailnet.md)), adding per-repository/per-org token scoping, or replacing the Backblaze B2 Cloudflare Worker (`packages/cache`) used by GitHub-hosted nightlies.

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit + PR #1790 tiebreaker rulings):

- ✅ **Standalone `quest cache serve` subcommand in `m0`:** decouple the HTTP task-cache server from `quest daemon` and ship it directly in `m0` next to [Support fast tailnet and loopback HTTP backend for quest test remote task cache](/quest/m0/task-cache-tailnet.md) so `moq-dev/moq.pro` and `moq-dev/moq` onboarding is not blocked behind `gate-slot-pool` and `quest daemon`, and an always-on cross-account HTTP service never restarts on per-UID version-skew drains when downstream repos pin older `quest` builds (rejected: hosting the HTTP listener inside `quest daemon`; building a separate server repo/binary).
- ✅ **Host-configured read-only vs read-write token scoping:** match `task-cache-tailnet.md`'s settled trust model (passes are scoped by repository + visibility and reachable only by unguessable SHA-256 digests over all hashed inputs with no listing endpoint; reject unauthenticated private reads and all uploads without a write token; rejected: per-repo/per-org token scoping; adding a third public-only credential tier).

Implementation design (`packages/cli/src/cache-serve.ts`, `packages/cli/src/main.ts`, `README.md`):

1. **CLI entrypoint & bind safety (`packages/cli/src/cache-serve.ts`, `main.ts`):**
   - `quest cache serve --listen <host:port> --dir <dir> --max-bytes <bytes> --read-token-file <path> --write-token-file <path>` (defaulting to loopback `127.0.0.1` and refusing startup when bound outside loopback unless both read and write token files are configured and readable).
   - Graceful `SIGTERM`/`SIGINT` shutdown draining in-flight uploads so atomic pass files are never left partial.
2. **Endpoints & storage:**
   - Implement `POST /tasks/lookup` and `POST /tasks/upload` matching `@kixel-ai/quest-core/core/task-cache` (`TASK_LOOKUP_LIMIT`, key length bounds, `TASK_UPLOAD_LIMIT`, repository + `public`/`private` isolation on disk, constant-time bearer-token comparison), plus the new `GET /tasks/pass/<visibility>/<key>` download route (returning the server's own pass URL in lookup hits, with no listing endpoint).
   - Enforce read-only token = lookup + pass download only (`403` on upload); read-write token = lookup + download + upload; reject unauthenticated requests on `private` visibility and on all uploads.
   - Write pass payloads atomically (temp file + rename) with background LRU eviction bounded to `--max-bytes`.
3. **Verification:**
   - End-to-end tests starting `quest cache serve --listen 127.0.0.1:0` against `quest test` with `QUEST_TASK_CACHE_URL=http://127.0.0.1:<port>`, verifying cache miss → upload → cross-worktree hit, read-only token upload rejection (`403`), `public`/`private` and repository isolation, unauthenticated private rejection, oversized-payload rejection, and LRU eviction.
   - Document `quest cache serve` in `README.md`.

## Required

- [Support fast tailnet and loopback HTTP backend for quest test remote task cache](/quest/m0/task-cache-tailnet.md) - ships the `QUEST_TASK_CACHE_URL` client contract and loopback/Tailscale `http://` pass-URL parser support this server pairs with
