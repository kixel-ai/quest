# [S] Own the model price catalog in Quest

## Goal

A new model is priced by a change in `kixel-ai/quest` alone, with incomplete sessions repriced when the catalog revision changes.

Non-goals: porting `token-max`'s session reader or removing the `token-max` binary or `flake.nix` input (deferred to a separate full `kixel-ai/quest` Rust rewrite brainstorm), adding a scheduled or automated price refresh (rejected in [kixel-ai/token-max#519](https://github.com/kixel-ai/token-max/pull/519)), or replacing `token-max doctor`.

## Plan

Stage 1 of [kixel-ai/quest#2358](https://github.com/kixel-ai/quest/issues/2358).

Decided 2026-12-23 (maintainer, `/quest-import` triage of #2358):
- ✅ Plan Stage 1 now (`[S]` price catalog in `kixel-ai/quest` via `token-max --prices-file`) and brainstorm a full `kixel-ai/quest` Rust rewrite separately (rejected: porting session reading to TypeScript, building a standalone Rust crate inside Bun/TS quest, holding Stage 1 for the full rewrite brainstorm, closing #2358).
- ✅ When `token-max` is eventually removed in the Rust rewrite, drop `token-max doctor` from `SETUP.md` without adding a replacement command (rejected: adding a `quest doctor` replacement).

Implementation:
- Copy the `models.dev` catalog (`models.json`, `retired.json`, `accepted.json`, `fetched`) and manual `refresh.jq` merge/validation recipe (`just prices`) from `kixel-ai/token-max` into `assets/prices/`. `assets/` is already included by `nix/package.nix` and `scripts/release/release-plan.ts`, and carries cleanly into a future Rust rewrite. Exclude `assets/prices/*.json` from Biome's formatter in `biome.jsonc` so `refresh.jq`'s one-model-per-line diffs stay intact.
- Embed `assets/prices/models.json` into the CLI bundle so source runs, Nix builds (`dist/quest.js`), and `just compile` standalone binaries all carry it without depending on checkout paths. Materialize it to a content-addressed file in Quest's state/cache directory and pass `--prices-file <path>` from `runTokenMax` (`packages/cli/src/sessions.ts`) so every caller (`main.ts`, `review.ts`, `implementer.ts`, `send.ts`, `reprice.ts`) prices from Quest's catalog. Keep `flake.nix`'s `token-max` input untouched (`kixel-ai/dotfiles` uses `token-max.follows = "quest/token-max"` and Stage 1 still executes `token-max`).
- Update `packages/cli/src/send.ts` (`requeueRepriced` and `Remembered.incomplete`) to key repricing on both Quest's catalog digest and `token-max` version instead of `tokenMaxVersion` alone, so incomplete sessions reprice whenever Quest's catalog changes without waiting for a `token-max` release. Note that `token-max`'s `Catalog::revision()` (`src/prices.rs`) hashes whether the catalog is bundled vs `--prices-file`, so switching to `--prices-file` shifts every `catalogRevision` once; verify tests and repricing handle that one-time shift without thrashing.
- Carry over [kixel-ai/token-max#520](https://github.com/kixel-ai/token-max/issues/520) (dated Gemini Flash rates): `token-max`'s `--prices-file` schema holds one undated `cost` per model (`src/prices.rs`), while `models.dev` already lists the 2027-01-01 doubled rates for `gemini-3.6-flash` and `gemini-3.8-flash`. Keep pre-2027 promotional rates active through 2026-12-31 (or align with dated-rate support if `token-max` adds it) rather than silently doubling pre-2027 Gemini Flash spend.
- Update `docs/telemetry.md` for catalog-revision repricing, and reconcile [Fail tests when a routed model has no catalog price](/quest/m0/pricing-coverage-gate.md) (point its test at `assets/prices/models.json` if it has already landed, or drop its `token-max#518` wait if it has not). Add tests covering embedded catalog loading (including bundled/compiled builds) and `requeueRepriced` on catalog change.

## Related

- [Fail tests when a routed model has no catalog price](/quest/m0/pricing-coverage-gate.md) - checks catalog coverage for routed models
- [Alert on unpriced sessions and fix host telemetry gaps](/quest/m0/host-telemetry-gaps.md) - alerts on unpriced models in live sessions
- [Retire Quest's Antigravity pricing after isolated-turn verification](/quest/m1/agy-isolated-pricing.md) - removes the separate `RATES` table in `advise.ts`
