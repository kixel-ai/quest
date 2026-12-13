# Factory insight

## Goal

Every `quest-*` skill session's telemetry lands in Kixel Quest's ClickHouse store through `quest`, and curated SQL views plus the built-in Quest dashboard (`packages/server/dashboards/`) distill it so the maintainer sees how the software factory performs and what to improve without running ad-hoc host scripts. Each model decision is visible with its outcome: who wrote, fixed, and reviewed each PR (harness, model, effort, A/B arm), its quest size (with historical `risk_tier` rows remaining readable), what it cost including later fix PRs, how its reviews went round by round, and what escaped and who found it.

GitHub keeps only what starting and landing a quest needs (`quest/`, PRs, `## Models`, `## Caused by`); `## Review` and `Implementer:` lines already post to Kixel Quest telemetry.

Non-goals: running review agents on `kixel.quest` itself; repository-level model or routing config; a blended score across axes; a synthetic replay bench (rejected 2026-11-22); legacy Cloudflare D1/R2/custom-HTML UI (superseded by self-hosted ClickHouse and the Quest dashboard in [visibility epic](/quest/m0/visibility/README.md)).

## Plan

Settled architecture (amended 2026-12-01, 2026-12-07 [#1665](https://github.com/kixel-ai/quest/pull/1665), 2026-12-10 backlog audit and 2026-12-12 dashboard replacement):

- **Internal monorepo + ClickHouse and the Quest dashboard:** `kixel.quest` serves `kixelated`, `kixel-ai`, and `moq-dev` from self-hosted ClickHouse and the built-in Quest dashboard (`packages/server/dashboards/`), sharing wire types in `packages/core` so sender and server cannot drift. Static bearer tokens and GitHub Actions OIDC authenticate ingest and `quest query` (no `quest login` OAuth).
- **Routing ships in `quest`:** `quest` ships fixed per-size writer/review/advice ladders (`packages/cli/src/models.ts`: 2 cross-family Codex+Claude review seats on `XS`–`XL`, Round 1 cross-check + advice-ladder tiebreaker); views here measure outcomes by the model and effort that actually ran to guide ladder updates.
- **Finders and severities are required:** `quest land` enforces `## Caused by` finder and (via [finder.md](/quest/m1/insight/finder.md)) severity so escapes attribute cleanly.
- **Milestone:** moved from `m0` to `m1` on 2026-12-10 (`m0` holds urgent breakage, `visibility/` cutover, and CI/queue/cache/gate velocity).

This epic owns verifying end-to-end ClickHouse and the Quest dashboard report coverage in `packages/server/test/` once all children merge (session record, routing decision, review rounds, `v_model_cells`, `v_pr_cost`, `v_escaped_bugs`, and the Models, Spend and Quality queries). Deploy each new ingestion capability before a released client begins sending it.
