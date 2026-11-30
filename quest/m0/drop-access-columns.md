# [S] Drop the per-repository access tables and the skew shims that internal-only left

## Goal

Remove the D1 tables and columns that per-repository access polling and public browsing used, and the shims that let the previous deploy's Worker and Durable Objects keep calling this one while it drained, so nothing stores or declares what no code reads.

## Plan

Start only after the internal-only gate has been deployed on `main` and one deploy has passed since, so no Worker or object of the previous version is left (`migrations/AGENTS.md`, `scripts/skew.ts`). Link the deploy run in the PR's Validation.

- Add a D1 migration dropping `readers`, `people.access_unknown`, `people.access_epoch`, `people.blocked_at`, `people.blocks`, `blocked`, `repositories.generation`, `generations`, `access_epoch`, `app.subscribed`, and `github_hosts`, in dependency order. Keep the historical migrations and verify that upgrading a populated database keeps people, sessions, tokens, `org_memberships`, and every repository row.
- Remove the shims: `Repository.hide`, `Info.generation` and the generations read in `Installation.refresh`, the `"budget"` refusal in `Admission` and the 503 in `reads.Outcome`.
- Delete the `Tokens` object's methods that nothing calls, after the same deploy; keep it for OAuth token refresh.
