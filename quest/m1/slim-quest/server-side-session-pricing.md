# [S] Serve model price catalog from packages/server (GET /ingest/prices)

## Goal

Move ownership of the 12.6k-line model price catalogs (`models.json`, `dated.json`, `retired.json`, `accepted.json`, `fetched`, `refresh.jq`) to `packages/server/assets/prices/` and serve the effective catalog JSON from `GET /ingest/prices` (authenticated with existing static ingest tokens and supporting `ETag` / `If-None-Match`), so `quest records flush` can fetch and cache it for `token-max --prices-file` without duplicating `token-max`'s per-request billing engine in TypeScript or bundling `models.json` into `packages/cli`.

Non-goals: re-implementing `token-max`'s per-request billing rules (5m/1h cache writes, fast mode, US 1.1x, service/context tiers) in `packages/server`, changing `POST /ingest/records` wire schemas, or deleting `packages/cli/assets/prices/` before `kixel.quest` deploys this endpoint (owned by [drop-cli-session-pricing.md](/quest/m1/slim-quest/drop-cli-session-pricing.md)).

## Plan

Decided 2026-12-27 (maintainer, `/quest-plan` scope reset; see [2026-12-27-scope-reset-and-routing-config.md](/docs/decisions/2026-12-27-scope-reset-and-routing-config.md)):

- ✅ Serve the price catalog from `packages/server` (`GET /ingest/prices`, cached on disk by the CLI for `token-max --prices-file`) rather than re-implementing `token-max`'s Rust pricing rules in TypeScript or keeping 12.6k lines of `models.json` compiled into `packages/cli` (rejected: duplicating `token-max`'s billing engine in `packages/server`; keeping `models.json` bundled in `packages/cli` permanently).

Implementation:

- **Relocate catalog to server (`packages/server/assets/prices/`, `packages/server/src/endpoints/prices.ts`, `packages/server/src/ingest.ts`):**
  - Copy `packages/cli/assets/prices/` into `packages/server/assets/prices/` (leaving `packages/cli/assets/prices/` intact until [drop-cli-session-pricing.md](/quest/m1/slim-quest/drop-cli-session-pricing.md) lands after deploy) and share/port the dated-overlay merge (`dated.json` applied over `models.json` as of the requested/current date) currently in `packages/cli/src/telemetry/prices.ts`.
  - Add `GET /ingest/prices` to `packages/server/src/ingest.ts` (under the existing static `QUEST_INGEST_TOKEN` bearer auth and Cloudflare Access bypass, requiring zero new tokens or Cloudflare routes), returning the effective catalog JSON with a strong `ETag` (the catalog SHA-256 digest) and `304 Not Modified` on matching `If-None-Match`.
  - Update `justfile` / `scripts/records/` price-refresh recipes to target `packages/server/assets/prices/` (keeping both copies synced only until `drop-cli-session-pricing.md` removes the CLI copy).
- **Tests (`packages/server/test/`, `tests/e2e/ingest/`):**
  - Unit and ingest tests verifying `GET /ingest/prices` rejects missing/invalid bearer tokens (`401`), returns the valid dated catalog JSON + `ETag` (`200`) for a valid ingest token, returns `304 Not Modified` on matching `If-None-Match`, and applies `dated.json` overrides accurately.
  - Verify `just check` (including `server-skew`) and `just test` pass.

## Related

- [Drop bundled session pricing catalogs from packages/cli](/quest/m1/slim-quest/drop-cli-session-pricing.md) - second phase fetching `GET /ingest/prices` and deleting `packages/cli/assets/prices/` once deployed
- [Externalize model routing ladders to a host-level config file](/quest/m1/slim-quest/externalize-model-routing.md) - sibling quest slimming model tables out of the CLI binary
