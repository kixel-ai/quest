# [M] Isolate quest CLI on its own GitHub App user-to-server token

## Goal

Add `quest auth login`, `quest auth logout`, and `quest auth status` using the dedicated `quest` CLI GitHub App's Device Flow (`ghu_` user-to-server token with automatic `ghr_` refresh), giving `quest` CLI its own 5,000/hr core and GraphQL rate-limit buckets separate from `gh`'s `gho_` token, with transparent fallback to `GH_TOKEN`/`GITHUB_TOKEN`/`gh auth token` when unsigned-in or on repositories without the App installed.

## Plan

Live verification on 2026-12-13 confirmed GitHub scopes GitHub App user-to-server tokens (`ghu_`) in an independent 5,000/hr bucket separate from `gh` CLI's OAuth token (`gho_`).

1. **Auth storage and device flow (`packages/cli/src/github-auth.ts`):**
   - Embed the public Client ID from [cli-github-app-setup.md](/quest/m0/github-quota/cli-github-app-setup.md) (allow `QUEST_GITHUB_APP_CLIENT_ID` override for testing).
   - Implement `quest auth login` via GitHub's RFC 8628 Device Flow (`POST https://github.com/login/device/code` and `POST https://github.com/login/oauth/access_token` with `client_id` only, no client secret).
   - Store `{ accessToken, expiresAt, refreshToken, refreshTokenExpiresAt, login }` in `$XDG_STATE_HOME/quest/github-auth.json` (`0600`, atomic write with lockfile so concurrent CLI runs never race a refresh).
   - Refresh expired/near-expiry (`< 5m`) `ghu_` tokens transparently via `grant_type=refresh_token` under the same file lock.
   - Implement `quest auth status` (showing active token source, user login, and remaining core/GraphQL quota) and `quest auth logout` (removing stored credentials).

2. **Token resolution & fallback (`packages/cli/src/github.ts`, `packages/cli/src/quota.ts`):**
   - Precedence: explicit `GH_TOKEN` / `GITHUB_TOKEN` env override -> valid `quest` GitHub App `ghu_` token -> `gh auth token --hostname github.com`.
   - For repositories where the `quest` CLI GitHub App is not installed (where `ghu_` receives `403`/`404` on repository access), retry once with `gh auth token` and cache the per-repo fallback decision briefly so external contributors and third-party repos keep working seamlessly.
   - Update `packages/cli/src/quota.ts` to sample the active `quest` token (and distinguish or report `quest` vs `gh` headroom cleanly without breaking ClickHouse `quota_samples`).
   - Update `README.md` `--help` examples and `SETUP.md` as needed.

3. **Tests:**
   - Unit tests for device flow polling (`authorization_pending`, `slow_down`, `expired_token`), atomic refresh locking, precedence (`GH_TOKEN` > `ghu_` > `gh auth token`), and automatic fallback on uninstalled-repo `403`/`404`.

## Required

- [cli-github-app-setup](/quest/m0/github-quota/cli-github-app-setup.md)
