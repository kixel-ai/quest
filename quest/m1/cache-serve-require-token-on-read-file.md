# [XS] Refuse anonymous public reads in quest cache serve when --read-token-file is set

## Goal

Make `quest cache serve` return `401 Unauthorized` to every anonymous request (including `public` lookups and downloads) whenever `--read-token-file` is provided, restrict `QUEST_TASK_CACHE_FALLBACK_URL` so unauthenticated non-loopback non-Kixel fallbacks are rejected loudly instead of failing mid-run with HTTP 401, and update `docs/caching.md` to match.

Non-goals: adding a new server flag or fallback read token, changing write-token authorization (`--write-token-file`), or changing the hosted Cloudflare Worker (`packages/cache`).

## Plan

Decided 2026-12-26 (maintainer, `/quest-import`): ✅ passing `--read-token-file` refuses all anonymous reads including `public`, and restrict `QUEST_TASK_CACHE_FALLBACK_URL` to `https://kixel.quest` or loopback anonymous servers (failing loudly on unauthenticated non-Kixel non-loopback fallbacks) instead of adding a separate fallback read token (rejected: adding `--require-token`; adding `QUEST_TASK_CACHE_FALLBACK_TOKEN`; keeping the reverse proxy in `dotfiles#1653`).

Implementation:

- **Server auth check (`packages/cli/src/ci/cache-serve.ts`)**:
  - In `serveCache`, when `read !== null` and `role === "anonymous"`, return `unauthorized()` (`401` with `WWW-Authenticate: Bearer`) for `GET /tasks/pass/public/...` and `POST /tasks/lookup` with `visibility: "public"` (as well as private routes and uploads).
  - Preserve existing behavior when `--read-token-file` is omitted (loopback server with no tokens or only `--write-token-file` still allows anonymous `public` reads and refuses anonymous `private` reads).
- **Fallback client contract (`packages/cli/src/ci/task-cache-remote.ts`)**:
  - Because `server()` (`packages/cli/src/ci/task-cache-remote.ts:383-389`) sends no token to a non-Kixel `QUEST_TASK_CACHE_FALLBACK_URL` and `refused()` (`:318-321`) fails hard on `401`, any non-loopback `quest cache serve` (which requires `--read-token-file` at `cache-serve.ts:191`) would break every `quest test` run that misses the primary cache.
  - Validate `QUEST_TASK_CACHE_FALLBACK_URL` / `fallback_url` at setup so it accepts only `https://kixel.quest` or a loopback address (`127.0.0.1` / `[::1]` / `localhost`, where a server can run without `--read-token-file`), rejecting non-loopback non-Kixel fallback URLs loudly with a clear configuration error explaining that non-loopback `quest cache serve` requires authentication.
- **CLI help & docs (`packages/cli/src/commands/`, `docs/caching.md`, `llms.txt`)**:
  - Update `quest cache serve --help` and `docs/caching.md` — specifically fixing both sentences in `docs/caching.md`:
    1. `"Without a token, public repositories read anonymously and private ones skip the lookup."` -> clarify this applies only to `https://kixel.quest` or a loopback `quest cache serve` without `--read-token-file`, whereas any server started with `--read-token-file` (including every non-loopback listener) requires a token for all reads.
    2. `"A fallback other than Kixel Quest gets no token, so it serves only public repositories, anonymously."` -> update to document that `QUEST_TASK_CACHE_FALLBACK_URL` supports `https://kixel.quest` (or an unauthenticated loopback server) only.
- **Tests (`packages/cli/test/cache-serve.test.ts`, `packages/cli/test/test-remote.test.ts`)**:
  - Verify a server started with `--read-token-file` returns `401` to anonymous `POST /tasks/lookup` (`public`) and anonymous `GET /tasks/pass/public/<id>`, returns `200` with the read or write token, and keeps anonymous `public` reads working when `--read-token-file` is omitted.
  - Verify `QUEST_TASK_CACHE_FALLBACK_URL` accepts `https://kixel.quest` and loopback URLs, and fails loudly with a clear configuration error for a non-loopback non-Kixel fallback URL (e.g. `http://100.64.0.7:8080`).
  - Run `just check` and `just test`.

## Closes

- [#2680](https://github.com/kixel-ai/quest/issues/2680)
