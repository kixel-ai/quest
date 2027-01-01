# [S] Add Grok 5 pricing and subscription multipliers to server

## Goal

Ensure `packages/server` prices `grok-5` and `grok-5-beta` requests in the served catalog (`GET /ingest/prices`) and maps them cleanly in ClickHouse spend and subscription-cost views (`packages/server/migrations/views/spend.sql`), so Grok sessions appear alongside Claude, Codex, and Antigravity from the first upload.

## Plan

- **Price catalog (`packages/server/assets/prices/` and `packages/server/src/prices.ts`)**:
  - Refresh `models.json` from `models.dev` (via `refresh.jq`, following `docs/telemetry/prices.md`) to pick up `xai/grok-5` and `xai/grok-5-beta`.
  - If `models.dev` does not yet list `grok-5` or `grok-5-beta`, add explicit rates matching xAI's published list schedule (`$2.00` input, `$0.20` cached input, `$6.00` output per 1M tokens, plus long-context tier above 256k tokens if published) and alias `grok-5-beta` to `grok-5` in `packages/server/src/prices.ts` `ALIASES` (matching `gemini-4-hydrogen-tiered`) until upstream publishes both IDs. Only add a `dated.json` entry for xAI's 50% beta discount if xAI publishes a concrete end timestamp.
- **ClickHouse spend & pool views (`packages/server/migrations/views/spend.sql`)**:
  - Add `'grok-5', 45.50` and `'grok-5-beta', 45.50` to `v_subscription_multipliers` (Priors `mypriors.com/subsidies` preliminary X Ultra measurement as of 2027-01-01; rechecked in `/quest/m1/model-check.md`).
  - Include `harness = 'grok'` in `v_subscription_cost`'s `api` pool mapping (`'grok'`) so `v_subscription_cost` accounts for Grok pool API spend once quota samples exist, without disturbing existing `claude`/`codex`/`agy` pools.
- **Verification**:
  - Add server unit/integration tests covering `priceCatalog()` resolution for `xai/grok-5` and `xai/grok-5-beta` and `v_subscription_multipliers` / `v_subscription_cost` with `grok` sessions.
  - Run `just fast` and `just gate` (including `server-skew` and `test-server-packages`).

## Related

- [Model check](/quest/m1/model-check.md) - rechecks `grok-5` / `grok-5-beta` multiplier and GA pricing on 2027-01-28
- [Grok token-max pin and telemetry](/quest/m1/grok/token-max-pin-and-telemetry.md) - feeds priced Grok sessions into these views
