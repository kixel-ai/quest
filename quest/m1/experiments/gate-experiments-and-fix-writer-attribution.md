# [S] Gate compiled experiments on configured telemetry and fix writer attribution

## Goal

Restore clean Opus-first built-in defaults for external `/quest-run` users (per [VISION.md](/VISION.md)) by gating compiled `EXPERIMENTS` on configured telemetry unless opted in via `models.json`, and fix the `v_pr_writers` survivorship-bias bug introduced by [#2892](https://github.com/kixel-ai/quest/pull/2892)'s hybrid Astra-start + Opus-iterate routing while keeping iterate `--arm`/`--cohort` attribution intact per [2026-12-21-opus-5-6-writers.md](/docs/decisions/2026-12-21-opus-5-6-writers.md).

Non-goals: ending active Kixel telemetry-fleet experiments in `packages/core/src/experiments.ts`, reverting [#2890](https://github.com/kixel-ai/quest/pull/2890) back to Astra `xhigh`, reverting [#2892](https://github.com/kixel-ai/quest/pull/2892)'s Opus-first iterates, or removing `--arm`/`--cohort` from iterate `routeCommand`s (which would reverse the 2026-12-28 maintainer decision in `docs/decisions/2026-12-21-opus-5-6-writers.md:27` and require editing `packages/cli/assets/AGENTS.md:70`).

## Plan

Decided 2026-12-29 (autonomous `/quest-plan` after 24h PR audit of [#2890](https://github.com/kixel-ai/quest/pull/2890) and [#2892](https://github.com/kixel-ai/quest/pull/2892)):

- ✅ Default compiled `EXPERIMENTS` to enabled only when telemetry ingest is configured (`ingestTarget(env) !== null`) while honoring explicit `"experiments": true | false` in `models.json` — so external `/quest-run` users without `models.json` receive the documented Opus-first built-in ladder instead of unknowingly landing in Kixel's 75% Astra writer split, while Kixel's telemetry-reporting fleet keeps enrolling cleanly into ClickHouse (rejected: keeping compiled experiments unconditionally on for external users; deleting compiled experiments from the codebase entirely).
- ✅ Fix `v_pr_writers` to attribute each PR from `implementing` sessions first (falling back to `iterating` only when no `implementing` session exists) while preserving iterate `--arm`/`--cohort` attribution per [2026-12-21-opus-5-6-writers.md](/docs/decisions/2026-12-21-opus-5-6-writers.md) (rejected: leaving `implementing` and `iterating` spend pooled in `v_pr_writers`, which re-attributes bad Astra starts needing heavy Opus rework to Opus 5.6; dropping iterate `--arm`/`--cohort`, which would break unrecorded-start PR attribution and conflict with `AGENTS.md:70`).

Implementation details:

1. **Telemetry-gated experiment default & labels (`packages/cli/src/review/models.ts`, `models-config.ts`, `packages/core/src/experiments.ts`, `docs/routing.md`):**
   - Update `resolveLadders()` (`packages/cli/src/review/models.ts:98-105`) and `ladders()` (`models.ts:115-122`) so when `config.experiments` is `undefined`, built-in experiment draws default to `ingestTarget(process.env) !== null` (explicit `experiments: true` or `experiments: false` in `models.json` still wins; a surface with its own `models.json` overrides still skips built-in draws for that surface). Update `models-config.ts:58` JSDoc and `docs/routing.md`.
   - Fix the inverted `Arm` JSDoc comment at `packages/cli/src/review/models.ts:147` and update `WRITER_EXPERIMENTS` Arm A labels in `packages/core/src/experiments.ts:50-55` to reflect hybrid Opus iterates (`"Astra high start (+ Opus iterate)"`).
2. **Fix `v_pr_writers` survivorship bias (`packages/server/migrations/views/models.sql:232-254`):**
   - Partition `v_pr_writers` attribution so `implementing` sessions take precedence over `iterating` sessions (ranking `argMax` by cost from `implementing` sessions alone, never a model's summed rework, and falling back to `iterating` only for PRs with zero `implementing` sessions). Keep `ui_writer_pulls` and `experimentQueries` (`packages/server/dashboards/routing.ts:192, 223`) accurate so Astra starts with expensive Opus rework stay attributed to Astra rather than Opus 5.6.
   - Update view comments and add a regression test in `packages/server/test/` proving a PR with $2 Astra `implementing` + $8 Opus `iterating` attributes its writer to Astra, still does when a $0.10 Opus `implementing` session precedes that rework, while an `iterating`-only PR falls back to Opus.
3. **Track suspected `claude-fable-5-2` double-halving in next model check (`quest/m1/model-check.md:20` — [#2928](https://github.com/kixel-ai/quest/pull/2928)):**
   - Add `claude-fable-5-2` (`12.30x`, suspected double-halving of `24.60x ÷ 2` in `packages/server/migrations/views/spend.sql:14`) to the post-Jan-3 `mypriors.com/subsidies` verification note in `quest/m1/model-check.md:20`.

Tests: unit tests in `packages/cli/test/models-config.test.ts`, `packages/cli/test/models.test.ts`, `packages/cli/test/experiments.test.ts`, and `packages/server/test/`; verify `just check` and `just test`.
