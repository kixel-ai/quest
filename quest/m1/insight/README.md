# [S] Factory insight

## Goal

Every `quest-*` skill session's telemetry lands in Kixel Quest's ClickHouse store through `quest`, and curated SQL views plus the built-in Quest dashboard (`packages/server/dashboards/`) distill it so the maintainer sees how the software factory performs and what to improve without running ad-hoc host scripts. Each model decision is visible with its outcome: who wrote, fixed, and reviewed each PR (harness, model, effort, A/B arm), its quest size (with historical `risk_tier` rows remaining readable), what it cost including later fix PRs, how its reviews went round by round, and what escaped and who found it.

GitHub keeps only what starting and landing a quest needs (`quest/`, PRs, `## Models`, `## Caused by`); `## Review` and `Implementer:` lines already post to Kixel Quest telemetry.

Non-goals: running review agents on `kixel.quest` itself; repository-level model or routing config; a blended score across axes; a synthetic replay bench (rejected 2026-11-22); legacy Cloudflare D1/R2/custom-HTML UI (superseded by self-hosted ClickHouse and the Quest dashboard in [visibility epic](/quest/m0/visibility/README.md)).

## Plan

Settled architecture (amended 2026-12-01, 2026-12-07 [#1665](https://github.com/kixel-ai/quest/pull/1665), 2026-12-10 backlog audit and 2026-12-12 dashboard replacement):

- **Internal monorepo + ClickHouse and the Quest dashboard:** `kixel.quest` serves `kixelated`, `kixel-ai`, and `moq-dev` from self-hosted ClickHouse and the built-in Quest dashboard (`packages/server/dashboards/`), sharing wire types in `packages/core` so sender and server cannot drift. Static bearer tokens and GitHub Actions OIDC authenticate ingest and `quest query` (no `quest login` OAuth).
- **Routing ships in `quest`:** `quest` ships fixed per-size writer/review/advice ladders (`packages/cli/src/review/models.ts`: 2 cross-family Codex+Claude review seats on `XS`–`XL`, Codex first, then Claude judging its findings, with a Neon tiebreaker); views here measure outcomes by the model and effort that actually ran to guide ladder updates.
- **Finders and severities are required:** `quest land` enforces `## Caused by` finder and severity so escapes attribute cleanly.
- **Milestone:** moved from `m0` to `m1` on 2026-12-10 (`m0` holds urgent breakage, `visibility/` cutover, and CI/queue/cache/gate velocity).

Coverage in `packages/server/test/` is done: `insight.test.ts` follows PRs from posted payloads to `v_model_cells`, `v_pr_cost`, `v_escaped_bugs` and the Models, Spend and Quality reads. Checked against live data on 2026-12-22, the Goal still missed one thing: sessions never arrived for whole repositories.

Hooks and `quest review` queue a session only where the root instructions carry Quest's reference line. Rewording it past its `Quests: ` prefix silenced every host at once: moq-dev/moq from 2026-12-14 to 12-18, and moq-dev/moq.pro on 12-12 and from 12-18 to 12-20. Sessions now queue under the reworded lines, `quest check` fails without a reference, and `/api/health` degrades when most of a repository's review rounds lack a session.

What remains is to send the sessions the hosts still hold, on each host that ran either repository, with a `quest` that has the flag:

```sh
quest records flush --resend-missing moq-dev/moq --resend-missing moq-dev/moq.pro --since 2026-12-11
```

`--dry-run` prints the counts first. The store keeps one row per session, so a repeat adds nothing. Then count review rounds with no session over those dates, and delete this quest.

Deploy each new ingestion capability before a released client begins sending it.

## Waiting

- Maintainer: Run the resend above on every host that ran moq-dev/moq or moq-dev/moq.pro in that window? It writes production session records and raises their recorded spend by what those sessions really cost.
  - Run it once kixel-ai/quest#2333 lands and hosts have its token-max (Recommended) - that token-max charges a forked session only for its own requests
  - Run it now - fills the gap sooner, and the view already collapses resumed copies that share a start
  - Leave the gap - those days keep understating reviewer and writer spend
