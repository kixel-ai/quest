# [M] Retire server decisions, turns, empty polls, and GitHub quota endpoints once no host sends them

## Goal

Remove dead server ingestion, protocol schemas, ClickHouse views, and dashboard queries/panels for retired CLI telemetry — `POST /ingest/decisions`, session `turns`/`emptyPolls`/`person` waits (stopped in [kixel-ai/quest#2497](https://github.com/kixel-ai/quest/pull/2497)), and `POST /ingest/quota` / GitHub quota samples & request counts (stopped in [kixel-ai/quest#2503](https://github.com/kixel-ai/quest/pull/2503)) — once fleet hosts have upgraded past those releases and no live sender posts them. Keep `POST /ingest/subscription-quota` and `subscription_quota_samples` intact.

Non-goals: touching `POST /ingest/subscription-quota` or `subscription_quota_samples`, changing `POST /ingest/host-metrics` contraction (owned by [slim-host-metrics-and-sender.md](/quest/m1/slim-quest/slim-host-metrics-and-sender.md)), or keeping historical `decisions` views/columns alive after retirement.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` rollout-gated retirements): ✅ plan both [#2505](https://github.com/kixel-ai/quest/issues/2505) and [#2506](https://github.com/kixel-ai/quest/issues/2506) together in `m1` gated on fleet rollout past `#2497` and `#2503`, dropping `/ingest/decisions`, `/ingest/quota`, `v_decision_convergence`, `ui_quota`, `ui_host_coverage` dead columns, `v_host_health` GitHub quota CTEs, dashboard panels, `turns`/`emptyPolls` parsers, `packages/protocol/src/quota.ts`, and dead columns cleanly once no host sends them (rejected: keeping historical `decisions` columns/views readable; leaving both unquested).

Amended 2026-12-28 (maintainer, `/quest-plan` parallelism audit): ✅ split out [retire-wire-baselines.md](/quest/m1/slim-quest/retire-wire-baselines.md) so `v0.39.42`'s stale `wire/{decisions,quota,records}.ts` payloads stop blocking `server-skew`, and drop the 7-day wait once a release containing `retire-wire-baselines.md` ships (ClickHouse confirmed all 8 active fleet hosts upgraded by `2026-12-26 11:04 UTC` with 63+ hours of zero arrivals across `decisions`, `quota_samples`, `quota_requests`, `empty_poll_turns`, `timing.active_ms`, and `person` waits; rejected: keeping a 7-day soak until `2027-01-03`).

Implementation:

- **Pre-flight sanity check before editing**:
  - Verify via `quest query` against `kixel.quest` that zero rows arrived since `2026-12-26 11:05:00` UTC in `decisions`, `quota_samples`, `quota_requests`, or `sessions` (`empty_poll_turns IS NOT NULL OR timing.active_ms IS NOT NULL OR arrayExists(w -> tupleElement(w, 'kind') = 'person', waits)`).
  - Check `quest/m1/mistake-audit.md`, `quest/m1/model-check.md`, and `packages/server/` for any remaining references to `v_decision_convergence` or retired columns and update or remove them.
- **Remove `/ingest/decisions`, `turns`, `emptyPolls`, and `person` wait support ([#2505](https://github.com/kixel-ai/quest/issues/2505))**:
  - Delete `POST /ingest/decisions`, `parseDecisions`, its `INGEST` entry in `packages/protocol/src/ingest.ts`, its line in `packages/server/src/registry.ts`, `packages/server/src/endpoints/decisions.ts`, `packages/server/test/wire/decisions.ts`, and `tests/e2e/ingest/decisions.test.ts` (updating `packages/server/test/{strict,github-token}.test.ts`, `tests/e2e/e2e.test.ts`, and `tests/e2e/ingest/writers.test.ts` that still import `wire/decisions`).
  - Remove `v_decision_convergence` (`packages/server/migrations/views/sessions.sql`, plus a `DROP VIEW IF EXISTS` migration), `decisions` from `v_stream_freshness` (`packages/server/migrations/views/health.sql`), `ui_host_coverage.decisions` (`packages/server/migrations/views/hosts.sql`), `decisions` from `overview.coverage` (`packages/server/dashboards/queries/overview.ts`), and decision report queries (`packages/server/dashboards/outcomes.ts`, `packages/server/dashboards/queries/quality.ts`).
  - Remove `turns` and `emptyPolls` parsers and `"person"` wait kind from `packages/core/src/record.ts` (dropping their `Unsent`/`Unemitted` entries in `packages/server/test/wire/records.ts`), plus the dead columns/row mappings populated solely by them (`active_ms`, `idle_ms`, `decision_wait_ms`, `person_wait_ms`, `empty_poll_turns`, `empty_poll_tokens` in `packages/server/src/endpoints/records.ts` and views/migrations as appropriate).
- **Remove `/ingest/quota` and GitHub quota dashboards/views ([#2506](https://github.com/kixel-ai/quest/issues/2506))**:
  - Delete `packages/protocol/src/quota.ts`, `packages/core/test/quota.test.ts`, and the `/ingest/quota` route/parser/row writers (`quota_samples`, `quota_requests`) (its `INGEST` entry, `packages/server/src/registry.ts` line, `packages/server/src/endpoints/quota.ts`, `packages/server/test/wire/quota.ts`, `INGEST.quota.path` in `packages/server/test/wire/http.ts`, and `tests/e2e/ingest/quota.test.ts`), leaving `/ingest/subscription-quota` and `subscription_quota_samples` untouched.
  - Remove `ui_quota` (plus a `DROP VIEW IF EXISTS` migration), `ui_host_coverage.quota_samples`, and the `quota_samples`/`quota_requests` CTEs in `v_host_health` (`packages/server/migrations/views/hosts.sql`), plus `quota_samples` from `overview.coverage` (`packages/server/dashboards/queries/overview.ts`), the "GitHub quota headroom" query (`packages/server/dashboards/queries/hosts.ts`), `systemFleet.quota` (`packages/server/dashboards/pages/system-fleet.ts`), and the REST/GraphQL quota columns in `packages/server/dashboards/ui/system-fleet.js`.
- **Migrations, wire skew, and tests**:
  - Add any needed ClickHouse view drops / migration steps cleanly, update `packages/server/test/{wire,strict,ui,ui-operations,fixture}.test.ts` and `docs/telemetry/ingest.md`, and verify `server-skew`, `just check`, and `just test` pass.

## Required

- [Retire stale wire-skew baselines](/quest/m1/slim-quest/retire-wire-baselines.md) - marks `decisions` and `quota` `Unposted` and `records` `turns`/`emptyPolls`/`person` `Unsent`/`Unemitted` so `server-skew` passes after a release

## Waiting

- kixel-ai/quest: a release tag containing the wire-baseline cleanup from `retire-wire-baselines.md` (verify `git show <latest-release-tag>:packages/server/test/wire/decisions.ts` and `quota.ts` export `Unposted` payloads and `records.ts` marks `turns`/`emptyPolls` `Unsent` and `person` `Unemitted`, and confirm via `quest query` zero arrivals since `2026-12-26 11:05:00` UTC)

## Closes

- [#2505](https://github.com/kixel-ai/quest/issues/2505)
- [#2506](https://github.com/kixel-ai/quest/issues/2506)

## Related

- [Expand POST /ingest/host-metrics for slim uploads and drop dead views](/quest/m1/slim-quest/expand-host-metrics-and-drop-dead-views.md) - companion server cleanup touching `views/hosts.sql` and `dashboards/pages/system-fleet.ts`
- [Contract the host-metrics wire to gate runs and admission waits once slim senders roll out](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - companion rollout-gated server contraction touching `views/hosts.sql`
