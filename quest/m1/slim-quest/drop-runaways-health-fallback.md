# [XS] Remove CLI /api/runaways fallback to /api/health after Access rollout

## Goal

Remove the temporary CLI fallback from `GET /api/runaways` to `GET /api/health` in `runawaySessionSignal()` once Cloudflare Access passes `/api/runaways` directly through to machine callers, leaving `/api/runaways` as the single endpoint for runaway-session signals.

Non-goals: changing `GET /api/runaways` or `GET /api/health` on `packages/server`, or changing local runaway cache TTL behavior.

## Plan

- **Remove fallback (`packages/cli/src/telemetry/health.ts`)**:
  - In `runawaySessionSignal()`, read only `/api/runaways` and delete the `404` / `3xx` fallback branch that retries `/api/health` and extracts `checks.runawaySessions`.
- **Update tests and docs (`packages/cli/test/runaways.test.ts`, `docs/telemetry.md`)**:
  - Replace the fallback test in `packages/cli/test/runaways.test.ts` with assertions confirming that 404 or 3xx from `/api/runaways` returns `null` without calling `/api/health`.
  - Update `docs/telemetry.md` to state that `quest pr status` and `quest records flush` read `/api/runaways` directly (removing the `/api/health` fallback sentence).
- **Verification**:
  - Confirm `GET https://kixel.quest/api/runaways` without credentials returns `401` (not a `3xx` redirect) in production before claiming.
  - Run `just check` and `just test`.

## Waiting

- kixel-ai/dotfiles: [kixel-ai/dotfiles#1627](https://github.com/kixel-ai/dotfiles/issues/1627) deployed in production and an unauthenticated `curl -si https://kixel.quest/api/runaways` returns `401` instead of a Cloudflare Access redirect

## Closes

- [#2710](https://github.com/kixel-ai/quest/issues/2710)
