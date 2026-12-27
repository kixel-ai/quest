# [S] Drop bundled session pricing catalogs from packages/cli

## Goal

Remove the 12.6k-line embedded price catalogs (`packages/cli/assets/prices/`) and build-time macro packing (`packages/cli/src/telemetry/prices-pack*.ts`) from `packages/cli` once `GET /ingest/prices` is deployed on `kixel.quest`, having `quest records flush` fetch and cache the catalog on disk (`$XDG_CACHE_HOME/quest/prices`) with `ETag` revalidation and pass it to `token-max sessions --prices-file`.

Non-goals: changing `token-max`'s per-request billing logic (5m/1h cache writes, fast mode, US 1.1x, service/context tiers, host-side `complete` and `unpricedCodes` all stay unchanged in `token-max`), changing `POST /ingest/records` wire schemas, or fetching prices for commands other than `quest records`.

## Plan

Decided 2026-12-27 (maintainer, `/quest-plan` scope reset; see [2026-12-27-scope-reset-and-routing-config.md](/docs/decisions/2026-12-27-scope-reset-and-routing-config.md)):

- ✅ Fetch and cache `GET /ingest/prices` on disk for `token-max --prices-file` once deployed, deleting the bundled `packages/cli/assets/prices/` catalog from the CLI binary without touching `token-max` or `POST /ingest/records` (rejected: duplicating `token-max`'s billing engine in `packages/server`; dropping bundled catalogs before `GET /ingest/prices` deploys).

Implementation:

- **Cached catalog fetcher (`packages/cli/src/telemetry/prices.ts`, `packages/cli/src/telemetry/sessions.ts`):**
  - Replace the build-time packed macro (`prices-pack.ts`, `prices-packed.ts`) with a cached HTTP fetch of `${QUEST_INGEST_URL}/ingest/prices` using `QUEST_INGEST_TOKEN` and `If-None-Match` (`ETag`), storing the catalog and its `ETag`/digest atomically under `$XDG_CACHE_HOME/quest/prices`.
  - On `304 Not Modified`, reuse the cached file immediately; on transient network failure when a previously cached catalog exists, warn and reuse the cached file (failing loud only when uncached and unreachable, or when `QUEST_INGEST_URL` is configured and auth fails with `401`/`403`).
  - Keep `pricingKey()` combining `tokenMaxVersion()` with the fetched catalog's `ETag` digest so catalog refreshes automatically trigger repricing of incomplete local sessions through existing `send.ts` logic without needing a CLI release.
  - Pass the cached catalog path to `token-max sessions --prices-file <path>`, keeping `token-max` as the sole pricing engine and preserving host-side `complete` and `unpricedCodes`.
- **Delete CLI catalog assets (`packages/cli/assets/prices/`, `quest.toml`, `justfile`):**
  - Delete `packages/cli/assets/prices/`, `packages/cli/src/telemetry/prices-pack.ts`, and `packages/cli/src/telemetry/prices-packed.ts`, and update `quest.toml` (`[tests.test-packages.unit_inputs]`) and `justfile`.
- **Tests (`packages/cli/test/`):**
  - Unit tests covering cold `200` fetch + atomic cache write, warm `304 Not Modified` reuse, transient offline fallback to cached catalog, fail-loud on cold unreachable/401, and `pricingKey()` changing when the server `ETag` changes.
  - Verify `just check` and `just test` pass.

## Waiting

- kixel.quest: deploy `packages/server` containing [server-side-session-pricing.md](/quest/m1/slim-quest/server-side-session-pricing.md) (verify `GET /ingest/prices` returns `200` with `ETag` using a valid ingest token and `server-deployed` includes the commit).

## Required

- [Serve model price catalog from packages/server (GET /ingest/prices)](/quest/m1/slim-quest/server-side-session-pricing.md) - server must serve the catalog before the CLI removes its bundled copy

## Related

- [Externalize model routing ladders to a host-level config file](/quest/m1/slim-quest/externalize-model-routing.md) - sibling quest slimming model tables out of the CLI binary
