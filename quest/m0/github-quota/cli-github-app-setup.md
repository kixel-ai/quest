# [XS] Create and install the public quest CLI GitHub App

## Goal

Create a dedicated public GitHub App for `quest` CLI user-to-server authentication (`Device Flow` enabled), install it on `kixel-ai` and `moq-dev`, and record its public Client ID so `quest auth login` can isolate all `quest` CLI reads and writes in a dedicated 5,000/hr user-to-server rate-limit bucket separate from `gh` CLI while keeping `kixel.quest`'s server App read-only.

## Plan

Creating a GitHub App under an organization and enabling Device Flow requires interactive GitHub web UI approval by an org owner; no agent can automate App creation.

1. Create a public GitHub App (e.g. `Kixel Quest CLI`) with **Device Flow enabled** and no webhook required.
2. Configure the minimum repository permissions needed by `quest` CLI commands (`review`, `merge`, `start`, `iterate`, `ready`, `release`, `status`, `pr`):
   - `Contents`: Read and write
   - `Pull requests`: Read and write
   - `Issues`: Read and write
   - `Commit statuses`: Read and write
   - `Checks`: Read-only
   - `Actions`: Read-only
   - `Metadata`: Read-only
3. Install the App on `kixel-ai` and `moq-dev` (all repositories).
4. Record the public Client ID (`Iv...`, not a secret) in this quest or in `packages/cli/src/github-auth.ts` so [cli-github-app-auth.md](/quest/m0/github-quota/cli-github-app-auth.md) embeds it cleanly.

## Waiting

- Maintainer (action): Create the public `quest` CLI GitHub App with Device Flow enabled and the permissions above, install it on `kixel-ai` and `moq-dev`, and share its public Client ID (`Iv...`). Verify with `curl -sf -X POST -H 'Accept: application/json' -d 'client_id=<CLIENT_ID>' https://github.com/login/device/code | jq -e '.device_code and .user_code'`.
