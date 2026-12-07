# [XS] Move queue-build workflow onto the generic public runner pool

## Goal

`.github/workflows/queue-build.yml` (`build` and `report` jobs) runs on the organization's shared `public` runner group (`runs-on: { group: public, labels: public }`) while preserving caller-repository and event guards, verified by real merge-queue runs under representative load so the legacy per-repository `quest-queue` runner can be retired in host configuration.

Non-goals: retiring the legacy `quest-queue` runner group itself (belongs in host configuration once verified live), or weakening reusable-workflow caller/event guards.

## Plan

Reverted from `public` back to `[self-hosted, quest-queue]` in [kixel-ai/quest#1502](https://github.com/kixel-ai/quest/pull/1502) after [kixel-ai/quest#1481](https://github.com/kixel-ai/quest/pull/1481) triggered `test-server` ClickHouse hook timeouts on shared hosts.

- Reapply the runner-routing update from [kixel-ai/quest#1481](https://github.com/kixel-ai/quest/pull/1481) across `.github/workflows/queue-build.yml`, `.github/workflows/queue.yml`, `.github/actionlint.yaml`, and `quest/m0/ci/release-checks-speed.md` once [Fix packages/server ClickHouse test timeouts](/quest/m0/test-server-clickhouse-timeout.md) lands.
- Confirm the trust-boundary comments in `queue-build.yml` and `queue.yml` accurately describe the shared `public` runner group's reusable-workflow allowlist and caller/event guards (never allowing fork PR workflows to reach the runner).
- Keep the legacy `quest-queue` runner available until real `merge_group` `build` and `report` runs on `public` pass under representative load; only then retire `quest-queue` in host configuration.

## Required

- [Fix packages/server ClickHouse test timeouts and process leaks under load](/quest/m0/test-server-clickhouse-timeout.md) - `test-server` must pass reliably on shared hosts before moving off dedicated `quest-queue`

## Closes

- [#1468](https://github.com/kixel-ai/quest/issues/1468)
