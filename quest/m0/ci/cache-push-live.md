# [S] Publish this repository's dev shell with quest cache push

## Goal

A `main` push of `kixel-ai/quest` publishes its dev shell to `nix.kixel.quest` with `quest cache push`, proving the OIDC push exchange end to end from the CLI: `quest.toml` lists `[repo] cache = ["devShells.default"]`, and a workflow on a GitHub-hosted runner with `permissions: id-token: write` runs it from the pushed commit's own CLI after each `main` push.

Verify on the deployed Worker that the first run uploads the closure the cache lacked, a second run uploads nothing and answers every reused path `refreshed` or `release`, and a fresh container with only `nix.kixel.quest-2` trusted substitutes the dev shell.

## Plan

- The Worker's `POST /push/missing` must be deployed first: the CLI fails loud with the Worker's 404 on a deployment without it.
- A GitHub-hosted runner, as the guide allows a public repository for jobs no pull request or merge waits on, so no queue candidate's checks share its machine.

- Decided 2026-11-30 (maintainer, /quest-run): ✅ keep this follow-up (rejected: dropping it).
