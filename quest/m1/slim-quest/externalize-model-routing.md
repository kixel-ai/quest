# [M] Externalize model routing ladders to a host-level config file

## Goal

Load writer, reviewer, and advice model ladders from a host-level JSON config file (`$XDG_CONFIG_HOME/quest/models.json`, defaulting to `~/.config/quest/models.json`, overridable via `QUEST_MODELS_FILE`) layered over clean built-in defaults in `packages/cli/src/review/models.ts`, so external `/quest-run` users can configure their own models and Kixel hosts can adjust temporary quota overrides without CLI PRs and releases — while keeping compiled A/B experiments (`packages/core/src/experiments.ts`) and `kixel.quest`'s `#models/experiments` dashboard working uninterrupted.

Non-goals: moving or toggling A/B experiment definitions outside git (`packages/core/src/experiments.ts` and `packages/server/dashboards/routing.ts` stay compiled per [quest/m1/experiments/README.md](/quest/m1/experiments/README.md)), remote-fetching routing config over HTTP from `kixel.quest`, putting model routing into `quest.toml`, changing review attestation formats or protected-path 2-seat rules, or moving `models.json` session pricing (owned by [server-side-session-pricing.md](/quest/m1/slim-quest/server-side-session-pricing.md)).

## Plan

Decided 2026-12-27 (maintainer, `/quest-plan` scope reset; see [2026-12-27-scope-reset-and-routing-config.md](/docs/decisions/2026-12-27-scope-reset-and-routing-config.md)):

- ✅ Externalize the base model ladders (`writers`, `reviews`, `advice`) to a host-level config file (`~/.config/quest/models.json` / `QUEST_MODELS_FILE`) overriding clean built-in defaults in `models.ts` while keeping compiled experiment definitions in `packages/core/src/experiments.ts` (rejected: keeping hardcoded personal quota overrides in `models.ts`; moving experiment definitions into host config, which breaks `#models/experiments` dashboard designs and running readouts like `review-m-single-opus`; remote-fetching routing from `kixel.quest`; putting routing in `quest.toml`).

Implementation:

- **Config schema and loader (`packages/core/src/routing-config.ts` or `packages/cli/src/review/models-config.ts`):**
  - Define a strict JSON schema for `~/.config/quest/models.json` allowing optional overrides of `writers` (`XS`..`XL`), `advice` (`XS`..`XL`), `reviews` (`XS`..`XL` with `seats` and `models`), plus an optional boolean `"experiments": false` to let external users disable compiled A/B draws.
  - Resolve config path from `QUEST_MODELS_FILE` (must exist if explicitly set — fail loud on missing or unreadable file) or `$XDG_CONFIG_HOME/quest/models.json` / `~/.config/quest/models.json` (absent default file silently uses built-in defaults; malformed JSON or invalid schema always fails loud).
  - Enforce safety invariants on loaded configs: known harnesses (`claude`, `codex`, `agy` for writers and advice; `claude`, `codex` for headless reviews), non-empty model IDs, and valid efforts (always refusing `max`).
  - **Advice-ladder rule (decided 2026-12-27, maintainer):** the built-in `ADVICE` defaults remain Neon → Opus (never Codex/Astra), preserving [2026-12-26-ban-astra-advice.md](/docs/decisions/2026-12-26-ban-astra-advice.md) and `AGENTS.md` for Quest's shipped defaults and Kixel hosts. An explicit host config file *may* list any supported writer harness (including `codex`) under `advice` so single-provider external users are not locked out.
- **Built-in defaults and compiled experiment preservation (`packages/cli/src/review/models.ts`):**
  - Keep `packages/core/src/experiments.ts` (including active cohorts like `review-m-single-opus` and `*-astra-opus` until their scheduled readouts complete) and `packages/server/dashboards/routing.ts` intact so unconfigured hosts continue drawing active cohorts and dashboard designs stay accurate.
  - Skip compiled experiment draws when `"experiments": false` is set or for any surface (`writers` / `reviews`) whose ladder is explicitly overridden in the host config, so a user's configured ladder always wins cleanly without silently enrolling them into unrelated arms.
  - Once host-level override support ships, remove temporary personal quota-reset workarounds from `WRITERS`/`REVIEWS` defaults (keeping clean baseline ladders that work out of the box for any Claude Code / Codex / Antigravity user).
  - Keep `quest models`, `quest review`, `quest next`, and `quest records route` reading the resolved ladders seamlessly, preserving `reviewLadder()`'s guarded 2-seat rule and `quest schema models`.
- **Docs & tests (`docs/routing.md`, `packages/cli/test/`):**
  - Document the config file path, `QUEST_MODELS_FILE`, schema, experiment-interaction rules, and built-in defaults in `docs/routing.md`.
  - Add unit tests covering: absent default config uses built-in defaults and active compiled experiments; valid host config overrides `writers`/`reviews`/`advice` and suppresses compiled experiments on overridden surfaces (and globally with `"experiments": false`); built-in `ADVICE` never includes Codex/Astra while explicit host config may; `QUEST_MODELS_FILE` missing or invalid JSON/effort (`max`)/unknown review harness fails loud; guarded PRs still enforce 2 seats regardless of single-seat config.
  - File a follow-up issue in `kixel-ai/dotfiles` once landed so Kixel hosts can deploy `models.json` for temporary quota overrides instead of shipping CLI releases.
- **Verification:** `just check` and `just test` pass.

## Related

- [Serve model price catalog from packages/server (GET /ingest/prices)](/quest/m1/slim-quest/server-side-session-pricing.md) - sibling quest slimming model/pricing data out of the CLI binary
- [Read out the M single-seat Opus review experiment](/quest/m1/experiments/m-single-opus-readout.md) - active reviewer experiment preserved in `packages/core/src/experiments.ts`
- [Model check](/quest/m1/model-check.md) - updates model audit guidance once routing config is externalized
