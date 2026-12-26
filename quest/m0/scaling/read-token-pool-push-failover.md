# [S] Harden readTokenPool push-check failover and 429 exhaustion reporting

## Goal

Ensure multi-App failover on `GET /ingest/github-token` and `canPush` never aborts early on one misconfigured or failing extra App while healthy candidates remain, and answers `HTTP 429` (`Retry-After` and `resetAt`) when every covering App's core REST quota is exhausted.

Non-goals: caching `canPush` for `GET /ingest/github-token` (it must stay `fresh: true` per [Buffer ClickHouse writes, deduplicate repository_names, cache pr-state push checks, and move webhook tree sync off-thread](/quest/m0/scaling/server-ingest-batching-and-auth-cache.md)), or changing the client-side `exhausted` wire contract.

## Plan

Decided 2026-12-26 (maintainer, `/quest-plan` GitHub quota resilience): ✅ plan the two Round 2 review notes from `kixel-ai/quest#2734` as a standalone `[S]` server hardening quest in `quest/m0/scaling/` (rejected: folding server pool failover into the CLI read/write quest).

Implementation:

- **Skip broken extra Apps during `pushAccess` (`packages/server/src/shared/github.ts`)**:
  - When a candidate's token mint, `/user/:id`, or `/repositories/:id/collaborators/:login/permission` lookup fails with a transient or credential/configuration error (e.g. suspended App, bad PEM, 401/422/5xx) while other covering candidates remain in `poolInstallations(...)`, log the failure with `console.error`, keep `lastError`, and `continue` to the next candidate — matching `readTokenPool.readToken`.
  - Keep actual permission denials (`permission === "none" || permission === "read"`) and identity/collaborator mismatch errors fail-closed (never retry a valid denial on another App).
- **Surface `AllAppsExhaustedError` cleanly only on universal primary REST exhaustion (`packages/server/src/shared/github.ts`, `packages/server/src/admission.ts`, `packages/server/src/ingest.ts`, `packages/server/src/endpoints/pr-state.ts`)**:
  - Track whether every covering candidate failed with a **primary** rate limit carrying a finite `primaryReset` timestamp (never treating secondary limits with `primaryReset: null` as primary exhaustion, so a mix of primary + secondary or all-secondary never produces `Infinity` / `RangeError` or an overlong cooldown). Only when every candidate reported a finite primary reset should `pushAccess` throw `AllAppsExhaustedError(earliestReset)`; otherwise rethrow `lastError` (`503`).
  - Handle `AllAppsExhaustedError` inside `writerAccess` (preserving permanent `403` refusal precedence across multi-repository batches so `POST /ingest/pr-state` and `GET /ingest/review-decisions` keep returning `403` for unauthorized repos and `503` per `docs/telemetry.md`, while `GET /ingest/github-token` returns `HTTP 429` with `Retry-After` and `resetAt` matching `docs/pull-requests.md`).
- **Verification**:
  - Extend `packages/server/test/read-token-pool.test.ts` and `packages/server/test/github-token.test.ts` (and `pr-state` tests) covering: (1) a cooled-down primary App + broken extra App (5xx/401 mint) failing over to a healthy second extra App or intact primary REST; (2) all covering Apps returning primary REST 403 `x-ratelimit-remaining: 0` during `canPush` answering `HTTP 429` with `Retry-After` and `resetAt` on `/ingest/github-token` while `/ingest/pr-state` still answers `503` (and permanent `403` first in a mixed batch); (3) secondary rate limits (`primaryReset: null`) or primary+secondary mixes returning `503` rather than `429` or `RangeError`; and (4) a valid `read`/`none` permission denial returning `false` immediately without trying additional Apps.
  - Run `just check` and `just test`.

## Related

- [Buffer ClickHouse writes, deduplicate repository_names, cache pr-state push checks, and move webhook tree sync off-thread](/quest/m0/scaling/server-ingest-batching-and-auth-cache.md) - touches `writerAccess` and `canPush` caching for `pr-state`
- [Route remaining CLI reads through App read tokens and prefer REST writes](/quest/m0/scaling/cli-app-reads-and-rest-writes.md) - companion CLI personal-GraphQL cleanup
