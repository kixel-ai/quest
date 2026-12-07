# [S] Read ingest and query settings from config files on every OS

## Goal

`quest` reads ingest settings from `$XDG_CONFIG_HOME/quest/ingest.json` (`{"url", "token"}`, owner-only permissions) and query settings from `$XDG_CONFIG_HOME/quest/query.json` (`{"url", "token"}`, owner-only permissions) when explicit environment variables are unset, so `quest records` LaunchAgents on macOS, scheduled tasks on Windows, hooks, `quest land`, and `quest query` work consistently on every OS without service-specific environment plumbing.

Non-goals: putting secrets in generated LaunchAgent plists, systemd units, scheduled tasks, or logs; or sharing one credential file between unattended senders and read-only `quest query`.

## Plan

Decided 2026-12-06 (maintainer, `/quest-plan` prioritizing the `kixel.quest` cutover):

- **Cutover sequencing:** ✅ keep file-based config in `m0` required by [Worker retirement](/quest/m0/visibility/retire-cf-worker.md), decoupled from DNS/webhook cutover ([webhooks.md](/quest/m0/visibility/webhooks.md)) so Linux hosts and `kixel.quest` do not wait on macOS/Windows rollout (rejected: blocking DNS cutover on `#1471`).
- **Separate files:** ✅ store ingest credentials in `$XDG_CONFIG_HOME/quest/ingest.json` (`{"url", "token"}`, mode `0600`) and query credentials in `$XDG_CONFIG_HOME/quest/query.json` (`{"url", "token"}`, mode `0600`) so query tokens stay isolated from unattended senders (rejected: a single `ingest.json` carrying an optional `queryToken`).

Implementation:

- Resolve ingest config through one shared helper in `packages/cli/src/tokens.ts` (`ingestTarget`), and query config through one shared helper in `packages/cli/src/query.ts`.
- Precedence and fail-loud rules (preserving `QUEST_INGEST_URL` as a shared URL variable for `quest ci post` OIDC, query-only hosts, and mixed env/file setups):
  - **Ingest (`ingestTarget`):** decide by `QUEST_INGEST_TOKEN`. When `QUEST_INGEST_TOKEN` is set in env, use env and require `QUEST_INGEST_URL` (error if URL is missing). When `QUEST_INGEST_TOKEN` is unset and `QUEST_INGEST_URL` is set in env, return `null` without reading `ingest.json` (so `quest ci post` falls through to `serverUrl(env)` + GitHub Actions OIDC, query-only hosts with `QUEST_INGEST_URL` + `QUEST_QUERY_TOKEN` keep `ingestTarget === null`, and an env URL is never combined with a file token). When neither `QUEST_INGEST_URL` nor `QUEST_INGEST_TOKEN` is set in env, read `$XDG_CONFIG_HOME/quest/ingest.json` (`{"url", "token"}`, mode `0600`) if present.
  - **Query (`quest query`):** decide by `QUEST_QUERY_TOKEN`. When `QUEST_QUERY_TOKEN` is set in env, use env and require `QUEST_INGEST_URL` (error if URL is missing). When `QUEST_QUERY_TOKEN` is unset, read `$XDG_CONFIG_HOME/quest/query.json` (`{"url", "token"}`, mode `0600`) even if `QUEST_INGEST_URL` / `QUEST_INGEST_TOKEN` are set in env (using both `url` and `token` from `query.json`, never combining an env URL with a file token).
  - Validate every URL (env or file) as origin-only HTTPS (or loopback HTTP) and every token as non-empty.
- Enforce owner-only file permissions on read (mode `0600` on POSIX and equivalent owner-only ACL check or documented guidance on Windows), failing loud on malformed JSON or loose permissions; never write secrets into generated plist/unit/task files or error messages.
- Preserve drain-before-switch safety between distinct `/ingest` origins: a login, reboot, or `quest records install` rerun must not silently retarget records queued for another `/ingest` origin.
- Test explicit env override, partial token-without-URL rejection, URL-only CI OIDC (`quest ci post`), query-only hosts (`QUEST_INGEST_URL` + `QUEST_QUERY_TOKEN` with hooks/sender/`quest land`), mixed env ingest + `query.json`, file fallback for hooks/sender/land/query, permission rejection, and old-queue drain with a new config on Unix and Windows paths.

## Closes

- [#1471](https://github.com/kixel-ai/quest/issues/1471)
