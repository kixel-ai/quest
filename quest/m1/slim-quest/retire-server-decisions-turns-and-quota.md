# [M] Retire server decisions, turns, empty polls, and GitHub quota endpoints once no host sends them

## Goal

Remove dead server ingestion, protocol schemas, ClickHouse views, and dashboard queries/panels for retired CLI telemetry — `POST /ingest/decisions`, session `turns`/`emptyPolls`/`person` waits (stopped in [kixel-ai/quest#2497](https://github.com/kixel-ai/quest/pull/2497)), and `POST /ingest/quota` / GitHub quota samples & request counts (stopped in [kixel-ai/quest#2503](https://github.com/kixel-ai/quest/pull/2503)) — once fleet hosts have upgraded past those releases and no live sender posts them. Keep `POST /ingest/subscription-quota` and `subscription_quota_samples` intact.

Non-goals: touching `POST /ingest/subscription-quota` or `subscription_quota_samples`, changing `POST /ingest/host-metrics` contraction (owned by [slim-host-metrics-and-sender.md](/quest/m1/slim-quest/slim-host-metrics-and-sender.md)), or keeping historical `decisions` views/columns alive after retirement.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` rollout-gated retirements): ✅ plan both [#2505](https://github.com/kixel-ai/quest/issues/2505) and [#2506](https://github.com/kixel-ai/quest/issues/2506) together in `m1` gated on fleet rollout past `#2497` and `#2503`, dropping `/ingest/decisions`, `/ingest/quota`, `v_decision_convergence`, `ui_quota`, `ui_host_coverage` dead columns, `v_host_health` GitHub quota CTEs, dashboard panels, `turns`/`emptyPolls` parsers, `packages/protocol/src/quota.ts`, and dead columns cleanly once no host sends them (rejected: keeping historical `decisions` columns/views readable; leaving both unquested).

Implementation:

- **Pre-flight rollout check before editing**:
  - Verify via `quest query` against `kixel.quest` over the past 7 days that:
    1. `sessions` (`SELECT host, groupUniqArray(rules_version) FROM sessions WHERE ingested_at >= now() - INTERVAL 7 DAY GROUP BY host`) shows every active host running a build past `#2497` / `#2503` (ignoring `unknown` and `dev` for a host that also reports a post-`#2503` build, since unqueued sessions record `unknown` and source runs record `dev` and step 2 covers them).
    2. `sessions` has zero recent rows populating retired session fields (`SELECT count() FROM sessions WHERE ingested_at >= now() - INTERVAL 7 DAY AND (empty_poll_turns IS NOT NULL OR timing.active_ms IS NOT NULL OR arrayExists(w -> tupleElement(w, 'kind') = 'person', waits))` returns `0`).
    3. `decisions`, `quota_samples`, and `quota_requests` have zero arrivals in the past 7 days (`SELECT max(ingested_at)` for each).
  - Check `quest/m1/mistake-audit.md`, `quest/m1/model-check.md`, and `packages/server/` for any remaining references to `v_decision_convergence` or retired columns and update or remove them.
- **Remove `/ingest/decisions`, `turns`, `emptyPolls`, and `person` wait support ([#2505](https://github.com/kixel-ai/quest/issues/2505))**:
  - Delete `POST /ingest/decisions`, `parseDecisions`, and its route/parser wiring in `packages/protocol/src/ingest.ts`, `packages/server/src/wire.ts`, `packages/server/src/rows.ts`, and `packages/server/src/ingest.ts` (or split per-endpoint handlers if [per-endpoint-ingest-and-wire-skew.md](/quest/m1/conflict-decoupling/per-endpoint-ingest-and-wire-skew.md) has landed).
  - Remove `v_decision_convergence`, `ui_host_coverage.decisions`, and decision report queries (`packages/server/migrations/views.sql`, `packages/server/dashboards/outcomes.ts`, `packages/server/dashboards/queries.ts`, `packages/server/dashboards/pages.ts`).
  - Remove `turns` and `emptyPolls` parsers (and `"person"` wait kind if unused) in `packages/core/src/record.ts`, plus the dead columns/row mappings populated solely by them (`active_ms`, `idle_ms`, `decision_wait_ms`, `person_wait_ms`, `empty_poll_turns`, `empty_poll_tokens` in `packages/server/src/rows.ts` and views/migrations as appropriate).
- **Remove `/ingest/quota` and GitHub quota dashboards/views ([#2506](https://github.com/kixel-ai/quest/issues/2506))**:
  - Delete `packages/protocol/src/quota.ts` and the `/ingest/quota` route/parser/row writers (`quota_samples`, `quota_requests`) in `packages/protocol/src/ingest.ts`, `packages/server/src/wire.ts`, `packages/server/src/rows.ts`, and ingest handlers, leaving `/ingest/subscription-quota` and `subscription_quota_samples` untouched.
  - Remove `ui_quota`, `ui_host_coverage.quota_samples`, and the `quota_samples`/`quota_requests` CTEs in `v_host_health` (`packages/server/migrations/views.sql`), plus the "GitHub quota headroom" panel and per-host GitHub quota readings (`packages/server/dashboards/queries.ts`, `packages/server/dashboards/pages.ts`, `packages/server/dashboards/ui/dashboard.js`).
- **Migrations, wire skew, and tests**:
  - Add any needed ClickHouse view drops / migration steps cleanly, update `packages/server/test/{wire,strict,ui,fixture}.test.ts` and `docs/telemetry.md`, and verify `server-skew`, `just check`, and `just test` pass.

## Waiting

- kixel-ai/quest: every active fleet host has upgraded past [#2497](https://github.com/kixel-ai/quest/pull/2497) and [#2503](https://github.com/kixel-ai/quest/pull/2503) and stopped sending decisions, turns, emptyPolls, `person` waits, or GitHub quota (verify via `quest query` over the past 7 days that `sessions` grouped by `host` shows a post-`#2497`/`#2503` `rules_version` with no older release builds — ignoring `unknown` and `dev` where a host also reports a post-`#2503` build — zero `sessions` rows have non-null `empty_poll_turns` or `timing.active_ms` or a `person` wait in `waits`, and `decisions`, `quota_samples`, and `quota_requests` have zero arrivals)

## Closes

- [#2505](https://github.com/kixel-ai/quest/issues/2505)
- [#2506](https://github.com/kixel-ai/quest/issues/2506)

## Related

- [Contract the host-metrics wire to gate runs and admission waits once every sender has upgraded](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - companion rollout-gated server contraction touching `views.sql` and `dashboards/queries.ts`
- [Split server ingest and wire handlers per endpoint](/quest/m1/conflict-decoupling/per-endpoint-ingest-and-wire-skew.md) - also touches `packages/server/src/{wire,rows}.ts` and `packages/protocol/src/ingest.ts`
