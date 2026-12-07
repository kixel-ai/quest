# [S] Read ingest and query settings from XDG ingest.json on macOS, Windows, and Linux

## Goal

Hooks, the installed record sender (`launchd` LaunchAgent on macOS, Scheduled Task on Windows, `systemd` on Linux), `quest review`, `quest host-metrics`, and `quest query` share one per-user `0o600` `$XDG_CONFIG_HOME/quest/ingest.json` fallback when `QUEST_INGEST_URL`, `QUEST_INGEST_TOKEN`, and `QUEST_QUERY_TOKEN` are not set in the environment, so non-Linux senders drain queues and report host metrics without writing secrets into service definitions or brittle OS env plumbing.

Non-goals: auto-writing credentials during `quest records install`, changing existing `systemd` `EnvironmentFile=` behavior when env vars are set, or silently retargeting already-queued records pinned to a previous destination.

## Plan

`packages/cli/src/service.ts` (`KEPT`) intentionally omits `QUEST_INGEST_URL` and `QUEST_INGEST_TOKEN` from LaunchAgent plists and Windows Scheduled Tasks while preserving `XDG_CONFIG_HOME`. When hooks export ingest env vars and the installed sender lacks them, `packages/cli/src/send.ts` stalls queued records waiting for destination match and `packages/cli/src/host-metrics.ts` skips sampling entirely.

Decided 2026-12-06 (maintainer, `/quest-import` of [kixel-ai/quest#1471](https://github.com/kixel-ai/quest/issues/1471)): ✅ read a single `0o600` `$XDG_CONFIG_HOME/quest/ingest.json` with `{ url, token, queryToken? }` provisioned externally (dotfiles/user), with `quest records install` never auto-writing credentials (rejected: ingest-only `{ url, token }` keeping `QUEST_QUERY_TOKEN` env-only; auto-capturing env into `ingest.json` on `quest records install`).

- Add one shared per-user ingest/query config resolver (alongside `packages/cli/src/tokens.ts` and `packages/cli/src/query.ts`) reading `$XDG_CONFIG_HOME/quest/ingest.json` (`{ url, token, queryToken? }`, validating URL origin/HTTPS-or-loopback just like `ingestTarget()` and keeping `token` and `queryToken` strictly separate).
- Precedence and fail-loud rules:
  - Keep `QUEST_INGEST_TOKEN` without `QUEST_INGEST_URL` (and `QUEST_QUERY_TOKEN` without `QUEST_INGEST_URL`) as hard errors: never send an explicit env token to a URL read from `ingest.json`.
  - Preserve URL-only OIDC and query-only hosts: when `QUEST_INGEST_URL` is set in env without `QUEST_INGEST_TOKEN`, `ingestTarget()` returns `null` (never throwing and never borrowing `ingest.json`'s static `token`), so `packages/cli/src/ci-post.ts` falls through to GitHub Actions OIDC and query-only hosts keep working.
  - For `quest query`, when `QUEST_INGEST_URL` is set in env without `QUEST_QUERY_TOKEN`, fall back to `ingest.json`'s `queryToken` only when `ingest.json`'s normalized `url` matches the env URL (never across mismatched origins); otherwise fail loud naming `QUEST_QUERY_TOKEN`.
  - When `QUEST_INGEST_URL` and the relevant token are both unset in env, read `{ url, token }` (for ingest) or `{ url, queryToken }` (for query) from `ingest.json`.
  - Never log token values in diagnostics or notices; keep secrets out of generated plist/Task Scheduler/systemd definitions.
  - Preserve destination pinning for already-queued records so switching `ingest.json` never silently retargets records queued for the previous destination.
- Update notices/errors in `send.ts`, `tokens.ts`, `query.ts`, and `host-metrics.ts` to mention `$XDG_CONFIG_HOME/quest/ingest.json` alongside the env vars, and document the file format and owner-only permissions (`0o600` on Unix / equivalent ACL on Windows) in `README.md`.
- Isolate `XDG_CONFIG_HOME` in `test/query.test.ts` (and any other bare `env: {}` unit tests) so a real `~/.config/quest/ingest.json` on a developer machine never leaks into tests.
- Tests: verify file fallback on ingest and query, complete-pair env override, URL-only `QUEST_INGEST_URL` falling through to OIDC in `ci-post.ts` without borrowing `ingest.json`'s static token, env token without URL rejection, same-origin vs mismatched-origin `queryToken` fallback, missing/malformed `ingest.json` behavior, destination-pinned queue preservation across config change, and zero secret leakage into generated LaunchAgent/Scheduled Task definitions.

## Closes

- [#1471](https://github.com/kixel-ai/quest/issues/1471)
