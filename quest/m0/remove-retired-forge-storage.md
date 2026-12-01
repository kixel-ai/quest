# [S] Remove the retired forge's storage and Durable Object classes

## Goal

Delete the retired `Refs` and `Mirror` Durable Object classes, the hosted forge's D1 tables and columns, and the placeholder installation with its refresh guard. Keep the raw store's historical logs readable by rebuild.

## Plan

The maintainer's 2026-11-29 pick was ✅ Keep this follow-up (rejected: dropping it). The code-only part, [#1109](https://github.com/kixel-ai/quest/pull/1109), removes the Repository RPC refusals, the `Refs` and `Mirror` RPC stubs, and the `HOSTED_REFS` and `HOSTED_MIRROR` bindings. Its Validation records that the production Worker it replaces called none of them.

Start only after a successful `deploy` run on public `main` shipped #1109's Worker. Link that run in the PR's Validation, as `packages/web/migrations/AGENTS.md` requires.

- Add a Wrangler migration with `deleted_classes: ["Refs", "Mirror"]`, delete `src/retired-forge.ts` and its export from `src/index.tsx`, and keep the original class creation migrations for existing deployments.
- Add a D1 migration, in dependency order, that removes the negative repository rows, the placeholder installation (id 0), `repositories.hosted_id` with its `repositories_hosted` index, `repositories.web`, and the `hosted_*` tables. Remove the `installationId === 0` guard in `Installation.refresh` (`src/repos.ts`) and its test, and the negative-id notes in `src/access.ts`. Keep the historical SQL migrations. Verify that upgrading a populated database preserves GitHub rows and their access.
- Keep skipping retired repository streams and events in the immutable R2 logs (`src/views.ts`).
- Keep the production GitHub App subscribed to `workflow_run` for scheduled completions and `workflow_job` for rerun discovery.
