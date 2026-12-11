# [S] Support fast tailnet and loopback HTTP backend for quest test remote task cache

## Goal

Allow `quest test`'s remote task cache to target a fast loopback or tailnet HTTP cache server (configured by host environment/config) ahead of or instead of `https://kixel.quest/tasks/*`, with optional fallback to the Backblaze B2 Cloudflare Worker, so both same-host accounts (local agents and `ci-slot` runners via loopback HTTP) and separate workstations/runners across the tailnet (via LAN HTTP) share `quest test` passes under one token-gated trust model without relaxing single-UID local disk cache ownership or paying B2/Cloudflare round-trips.

Non-goals: deploying or operating the HTTP cache server itself (which lives in host configuration per `AGENTS.md`), relaxing single-UID ownership on `~/.cache/quest/tasks` (same-host disk sharing was dropped in favor of loopback HTTP), changing the `@kixel-ai/quest-core` task digest formula, granting write tokens to external-contributor runs, or weakening public/private repository cache isolation.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` CI velocity overhaul, Q2, refined after Round 1 review):

- ✅ **One token-gated HTTP trust model for both same-host and cross-host sharing:** dropped the shared-group local disk cache (`quest/m0/task-cache-same-host.md`) to avoid cross-UID `utimes` `EPERM` handling, group-writable directory permissions, and contradicting [CI epic](/quest/m0/ci/README.md)'s single-UID local cache policy. Local `~/.cache/quest/tasks` stays strictly single-UID (`0o700`), and both same-host (local agent + `ci-slot` runner over loopback HTTP) and cross-host (workstations + CI runners over tailnet HTTP) pass sharing go through this endpoint.
- ✅ **Fast loopback/tailnet HTTP backend with optional B2 fallback:** after unblocking and landing [kixel-ai/quest#1092](https://github.com/kixel-ai/quest/pull/1092) without waiting on `v_cache_repeats`, configure `quest test` to read and write passes through the loopback/tailnet HTTP cache server, with optional read fallback to the `https://kixel.quest/tasks/*` B2 Worker (e.g. to pick up passes published by GitHub-hosted nightlies).
- ✅ **Writer-authored uploads only:** align upload authority strictly with [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md) and [CI epic](/quest/m0/ci/README.md): grant write tokens only to trusted runs on maintainer/writer-authored heads (maintainer workstations/agents and merge-queue runners whose OS account never runs unreviewed external PRs). External-contributor heads (including land-fixer/agent sessions executing external PR code) never receive a write token and stay read-only (`--no-local-cache`).

Implementation design (`packages/cli/src/task-cache-remote.ts`, `packages/cli/src/test.ts`, `packages/cli/src/main.ts`, `README.md`):

1. **Configurable primary + optional fallback endpoints:**
   - Allow configuring the remote task-cache base URL via environment/config (e.g. `QUEST_TASK_CACHE_URL`, defaulting to `https://kixel.quest` when unset; permit `http://` for loopback `127.0.0.1` / `[::1]` and WireGuard-encrypted Tailscale addresses `100.64.0.0/10` / `[fd7a:115c:a1e0::/48]` alongside `https://`, refusing plain `http://` elsewhere) and an optional secondary read-fallback URL (`QUEST_TASK_CACHE_FALLBACK_URL`, e.g. `https://kixel.quest` when `QUEST_TASK_CACHE_URL` points at the loopback/tailnet server).
   - Keep the exact `/tasks/lookup` and `/tasks/upload` JSON wire protocol from `@kixel-ai/quest-core/core/task-cache` (`TaskLookup`, `TaskUpload`, `parseTaskPass`), and extend `parseTaskLookupAnswer` (via an optional allowed-origin parameter passed by `task-cache-remote.ts`) so `http://` hit pass URLs are accepted strictly when they match the configured loopback (`127.0.0.1` / `[::1]`) or WireGuard Tailscale (`100.64.0.0/10` / `[fd7a:115c:a1e0::/48]`) cache origin while keeping `https://`-only everywhere else.
2. **Token-gated reads and writer-only writes with strict credential scoping:**
   - Support a host-configured bearer token for the loopback/tailnet endpoint (separate from public/B2 org tokens) with distinct read-only vs read-write token scoping so trusted workstations, local agents, and `ci-slot` runners can look up AND upload passes strictly on writer-authored heads, while any run executing external-contributor code receives at most a read-only lookup token (never a write token) and runs with `--no-local-cache`.
   - Keep cache tokens out of task subprocess environments (never leak `QUEST_TASK_CACHE_*` tokens to executed commands).
   - Never leak the loopback/tailnet or org bearer token to a cross-origin redirect or presigned B2 URL: attach `Authorization` only when fetching a pass URL whose origin matches the configured cache endpoint, and omit it for presigned external URLs.
   - Preserve strict `visibility` (`public` vs `private`) separation on every lookup and upload.
3. **Optional fallback lookup and fail-loud error policy:**
   - On a batch lookup miss from the primary loopback/tailnet server, if `QUEST_TASK_CACHE_FALLBACK_URL` is configured, query the fallback endpoint for the remaining missed digests only; cache any fallback hit locally (unless `--no-local-cache`) and leave fallback reads read-only (do not backfill the primary server from a fallback read).
   - Keep fail-loud behavior on HTTP 401/403/5xx or network errors from configured endpoints (with `--no-remote-cache` remaining the explicit offline/outage escape hatch).
4. **Verification:**
   - Add tests in `test/test.test.ts` (and `test/task-cache.test.ts`) against mocked HTTP servers covering: custom `QUEST_TASK_CACHE_URL` (loopback, Tailscale CGNAT/ULA HTTP, HTTPS, and refusal of plain public HTTP) lookup and upload; `parseTaskLookupAnswer` accepting same-origin loopback/Tailscale `http://` pass URLs and rejecting non-loopback/non-Tailscale `http://` pass URLs; primary miss falling through to `QUEST_TASK_CACHE_FALLBACK_URL`; read-only token allowing lookup and refusing upload; cache tokens stripped from task subprocess environments; same-origin bearer auth sent to tailnet pass downloads and stripped on cross-origin presigned URLs; strict public/private visibility routing; and fail-loud error handling on primary/fallback auth or 5xx failures.
   - Document `QUEST_TASK_CACHE_URL` and `QUEST_TASK_CACHE_FALLBACK_URL` concisely in `README.md`.

## Required

- [Share task results across hosts through Kixel Quest](/quest/m0/ci/task-cache-remote.md) - ships the base remote task-cache client and wire protocol in `quest test`
