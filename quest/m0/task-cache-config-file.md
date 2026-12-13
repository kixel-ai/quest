# [S] Read remote task cache settings from quest/task-cache.json

## Goal

Let `quest test` read its custom remote task cache endpoint and tokens from `${XDG_CONFIG_HOME:-$HOME/.config}/quest/task-cache.json` on every run (matching `ingest.json` and `query.json` in `packages/cli/src/user-config.ts`), with `QUEST_TASK_CACHE_*` environment variables overriding it as a single source, so hosts and runner slots can rotate tokens cleanly on disk without shell `BASH_ENV` token injection or draining and restarting runners.

Non-goals: storing Kixel Quest's org read token (`QUEST_TASK_CACHE_TOKEN`) or Actions OIDC settings in `task-cache.json`, changing `quest cache serve`'s CLI flags, or modifying host-configuration repositories here.

## Plan

- **Config file format and validation (`packages/cli/src/user-config.ts` and `packages/cli/src/task-cache-remote.ts`):**
  - Read `${XDG_CONFIG_HOME:-$HOME/.config}/quest/task-cache.json` on every run with the same POSIX ownership and mode enforcement as `readTarget()` (`stat.uid === process.getuid()`, `(stat.mode & 0o077) === 0`, stripping UTF-8 BOM, never echoing file contents or tokens in errors).
  - Accepted JSON shape: an object with required `url` (validated by `endpoint()`: HTTPS, or HTTP to loopback or Tailscale) and optional `fallback_url` (validated by `endpoint()`, distinct from `url`), `read_token`, and `write_token` (each non-empty string validated by `bearerToken()` as base64url). Reject unknown keys or non-string/empty values loudly.
- **Single-source credential isolation (never mix env and file):**
  - Follow `ingestTarget()`'s single-source rule (`packages/cli/src/tokens.ts:60-66`): if ANY host task-cache environment variable (`QUEST_TASK_CACHE_URL`, `QUEST_TASK_CACHE_FALLBACK_URL`, `QUEST_TASK_CACHE_URL_TOKEN`, `QUEST_TASK_CACHE_URL_WRITE_TOKEN`) is non-empty after trimming (`trim() !== ""`) in `io.env`, use ONLY the environment variables and ignore `task-cache.json` completely (an empty exported variable such as `QUEST_TASK_CACHE_URL=` counts as unset).
  - This guarantees an explicit env URL can never accidentally send a token from `task-cache.json`, and an explicitly read-only env configuration (`QUEST_TASK_CACHE_URL` without a write token, or with only `QUEST_TASK_CACHE_URL_TOKEN`) can never inherit a file `write_token`.
  - Keep `QUEST_TASK_CACHE_TOKEN` (for `https://kixel.quest`, e.g. as `fallback_url`) and Actions OIDC independent for `https://kixel.quest`, and keep task subprocesses isolated (file credentials never enter child task environments; `taskCacheEnvironment` continues stripping `QUEST_TASK_CACHE_*` and OIDC variables).
- **Docs & help:** document `task-cache.json` in `packages/cli/src/main.ts` (`quest test --help` and `quest cache serve --help`) and `README.md`, noting that read-only container/service mounts should mount the config directory rather than the file itself so atomic replacements are visible on the next invocation.
- **Verification:** add unit tests in `test/task-cache-remote.test.ts` covering:
  - reading `url`, `fallback_url`, `read_token`, and `write_token` from `task-cache.json` (including read-only mode using `read_token` without uploading);
  - atomic file replacement rotating the bearer token across two consecutive `remoteTaskCache` runs without restarting or changing env;
  - single-source override: setting `QUEST_TASK_CACHE_URL` (alone or with `QUEST_TASK_CACHE_URL_TOKEN`) ignores `task-cache.json`'s `write_token`, `read_token`, and `fallback_url`;
  - rejecting wrong ownership/permissions (`0o644`), unknown keys, invalid URLs, same `url`/`fallback_url`, and non-base64url tokens without leaking the token string in error messages;
  - `just check` and `just test` pass.

## Closes

- [#1938](https://github.com/kixel-ai/quest/issues/1938)
