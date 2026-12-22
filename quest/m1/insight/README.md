# [M] Factory insight

## Goal

Every `quest-*` skill session's telemetry lands in Kixel Quest's ClickHouse store through `quest`, and curated SQL views plus the built-in Quest dashboard (`packages/server/dashboards/`) distill it so the maintainer sees how the software factory performs and what to improve without running ad-hoc host scripts. Each model decision is visible with its outcome: who wrote, fixed, and reviewed each PR (harness, model, effort, A/B arm), its quest size (with historical `risk_tier` rows remaining readable), what it cost including later fix PRs, how its reviews went round by round, and what escaped and who found it.

GitHub keeps only what starting and landing a quest needs (`quest/`, PRs, `## Models`, `## Caused by`); `## Review` and `Implementer:` lines already post to Kixel Quest telemetry.

Non-goals: running review agents on `kixel.quest` itself; repository-level model or routing config; a blended score across axes; a synthetic replay bench (rejected 2026-11-22); legacy Cloudflare D1/R2/custom-HTML UI (superseded by self-hosted ClickHouse and the Quest dashboard in [visibility epic](/quest/m0/visibility/README.md)).

## Plan

Settled architecture (amended 2026-12-01, 2026-12-07 [#1665](https://github.com/kixel-ai/quest/pull/1665), 2026-12-10 backlog audit and 2026-12-12 dashboard replacement):

- **Internal monorepo + ClickHouse and the Quest dashboard:** `kixel.quest` serves `kixelated`, `kixel-ai`, and `moq-dev` from self-hosted ClickHouse and the built-in Quest dashboard (`packages/server/dashboards/`), sharing wire types in `packages/core` so sender and server cannot drift. Static bearer tokens and GitHub Actions OIDC authenticate ingest and `quest query` (no `quest login` OAuth).
- **Routing ships in `quest`:** `quest` ships fixed per-size writer/review/advice ladders (`packages/cli/src/models.ts`: 2 cross-family Codex+Claude review seats on `XS`–`XL`, Round 1 cross-check + advice-ladder tiebreaker); views here measure outcomes by the model and effort that actually ran to guide ladder updates.
- **Finders and severities are required:** `quest land` enforces `## Caused by` finder and severity so escapes attribute cleanly.
- **Milestone:** moved from `m0` to `m1` on 2026-12-10 (`m0` holds urgent breakage, `visibility/` cutover, and CI/queue/cache/gate velocity).

Coverage in `packages/server/test/` is done: `insight.test.ts` follows PRs from posted payloads to `v_model_cells`, `v_pr_cost`, `v_escaped_bugs` and the Models, Spend and Quality reads. Checked against live data on 2026-12-22, the Goal still misses one thing, which this epic owns: sessions never arrive for whole repositories.

Every review round should have a session record. About 1,700 review sessions on `moq-dev/moq` (2026-12-15 to 12-18) and 238 on `moq-dev/moq.pro` (12-18 to 12-20) have none, from every sending host at once, while their review rounds arrived and other repositories' sessions kept landing. Writer sessions are missing too: 102 of the 215 `quest/*` PRs opened on 12-17 and since landed have any session. No stored decision lacks its session, so the records were probably never accepted rather than lost in the store. Find where `packages/cli/src/send.ts` drops or strands them, resend what the hosts still hold (all 60 transcripts sampled on one host remain), and have `/api/health` report review rounds that have no session after a flush should have sent one, since the `sessions` stream reads fresh throughout.

Deploy each new ingestion capability before a released client begins sending it.
