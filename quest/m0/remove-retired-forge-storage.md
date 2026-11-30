# [S] Remove the retired forge's storage and Durable Object bindings

## Goal

Remove the retired `Refs` and `Mirror` Durable Object exports and bindings, the temporary Repository RPC refusals used during retirement, and the hosted forge's D1 tables and columns. Keep the raw store's historical logs readable by rebuild.

## Plan

The maintainer's 2026-11-29 pick was ✅ Keep this follow-up (rejected: dropping it).

- Verify that a successful `deploy` on `main` shipped the Worker that retired hosted forge calls. Link the run in the cleanup PR's Validation before dropping storage, as `migrations/AGENTS.md` requires.
- Add a Wrangler migration deleting `Refs` and `Mirror`. Keep the original class creation migrations for existing deployments.
- Add a D1 migration removing negative repository rows, the placeholder installation, `repositories.hosted_id`, `repositories.web`, and the `hosted_*` tables in dependency order. Remove the refresh guard for the placeholder in `Installation`. Keep the historical SQL migrations and verify that upgrading a populated database preserves GitHub rows and their access.
- Keep skipping retired repository streams and events in the immutable R2 logs.
- Keep the production GitHub App subscribed to `workflow_run` for scheduled completions and `workflow_job` for rerun discovery.
