# [M] Serve the loopback and tailnet HTTP task cache from quest daemon

## Goal

Add an opt-in HTTP listener to `quest daemon` implementing the exact `/tasks/lookup` and `/tasks/upload` wire protocol from `@kixel-ai/quest-core/core/task-cache`, with token-gated read-only vs read-write scoping, strict public/private visibility isolation, and size-bounded LRU disk storage, so workstations and CI/land hosts share `quest test` passes over loopback and Tailscale with zero separate third-party cache server.

Non-goals: deploying systemd units or Tailscale exposure (owned by host configuration), changing the `@kixel-ai/quest-core` wire schema, or replacing the Backblaze B2 Cloudflare Worker (`packages/cache`) used by GitHub-hosted nightlies.

## Plan

Decided 2026-12-10 (maintainer, CPU-velocity audit):

- ✅ Serve the loopback/tailnet HTTP task cache directly inside `quest daemon` rather than maintaining a separate cache server binary, reusing `@kixel-ai/quest-core/core/task-cache` parsers and matching the client contract in [Support fast tailnet and loopback HTTP backend for quest test remote task cache](/quest/m0/task-cache-tailnet.md) (rejected: separate standalone server repo/binary; relaxing single-UID `~/.cache/quest/tasks` permissions).

Implementation design (`packages/cli/src/daemon-cache.ts`, `packages/cli/src/daemon.ts`, `packages/cli/src/main.ts`, `README.md`):

1. **HTTP listener & configuration:**
   - Opt-in via `quest daemon --task-cache-listen <host:port>` (restricted by default to loopback `127.0.0.1` / `[::1]` or explicit Tailscale bind address), `--task-cache-dir <dir>`, `--task-cache-max-bytes <bytes>`, and separate token-file flags (`--task-cache-read-token-file`, `--task-cache-write-token-file`; refuse startup if bound outside loopback without read/write tokens configured).
2. **Wire-compatible endpoints & isolation:**
   - Implement `POST /tasks/lookup`, `POST /tasks/upload`, and `GET /tasks/pass/<visibility>/<key>` matching `packages/cache/src/tasks.ts` and `@kixel-ai/quest-core/core/task-cache` (`TASK_LOOKUP_LIMIT`, key length bounds, `public` vs `private` namespace separation on disk, constant-time bearer-token comparison).
   - Enforce read-only token = lookup + pass download only (403 on upload); read-write token = lookup + download + upload; reject unauthenticated requests on private visibility and on all uploads.
   - Store pass payloads atomically (write temp + rename) with bounded size limits per pass and background LRU eviction to `--task-cache-max-bytes`.
3. **Verification:**
   - End-to-end tests running a real `quest daemon --task-cache-listen 127.0.0.1:0` against `quest test` with `QUEST_TASK_CACHE_URL`, verifying cache miss → upload → cross-worktree hit, read-only token upload rejection, `public`/`private` isolation, oversized-payload rejection, and LRU eviction.
   - Document the daemon task-cache flags in `README.md`.

## Required

- [Implement quest daemon for in-memory tree hashing and event-driven gate admission](/quest/m1/daemon/core.md) - provides the `quest daemon` process lifecycle and CLI entrypoint
- [Support fast tailnet and loopback HTTP backend for quest test remote task cache](/quest/m0/task-cache-tailnet.md) - ships the `QUEST_TASK_CACHE_URL` client contract this server implements
