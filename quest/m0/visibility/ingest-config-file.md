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
- Precedence and fail-loud rules: if either explicit env var of a pair (`QUEST_INGEST_URL` / `QUEST_INGEST_TOKEN`, or `QUEST_INGEST_URL` / `QUEST_QUERY_TOKEN`) is set, do not read the corresponding file — use the explicit env pair and reject a partial explicit pair (never combine an env URL with a file token or vice versa). When neither env var in the pair is set, read the JSON file if present, validating origin-only HTTPS (or loopback HTTP) URL and non-empty token.
- Enforce owner-only file permissions on read (mode `0600` on POSIX and equivalent owner-only ACL check or documented guidance on Windows), failing loud on malformed JSON or loose permissions; never write secrets into generated plist/unit/task files or error messages.
- Preserve drain-before-switch safety between distinct `/ingest` origins: a login, reboot, or `quest records install` rerun must not silently retarget records queued for another `/ingest` origin.
- Test explicit env override, partial explicit env rejection, file fallback for hooks/sender/land/query, permission rejection, and old-queue drain with a new config on Unix and Windows paths.

## Closes

- [#1471](https://github.com/kixel-ai/quest/issues/1471)
