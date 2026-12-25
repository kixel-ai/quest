# [M] Delete quest host-metrics MoQ publisher, server live-host subscriber, and @moq CLI deps

## Goal

Remove the unpromoted `quest host-metrics` MoQ publisher, drop `@moq/net` and `@moq/json` from `packages/cli`, and delete the unused server/dashboard MoQ live-host subscriber (`host-history.ts`, `host-subscription.ts`, `dashboards/hosts.ts`, `dashboards/ui/live.ts`) now that live OS/cache monitoring runs on `prometheus-node-exporter` + `grafana-alloy`, cutting ~2,000+ LoC across CLI, protocol, core, and server.

Non-goals: deleting historical ClickHouse tables (`server-skew` / historical data retention stays intact) or removing Prometheus/cAdvisor exporters in `kixel-ai/dotfiles`.

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan` CLI deletion diet, retiring `quest/m1/live-hosts/README.md` and `quest/m1/live-hosts/try-publisher.md`): ✅ delete `quest host-metrics`, drop `@moq/net` and `@moq/json` from `packages/cli`, AND delete the unused server/dashboard MoQ live-host subscriber (rejected: extracting `quest host-metrics` to a separate package; keeping the server subscriber while deleting only the CLI command; keeping `quest host-metrics` until tried).

Implementation:

- **Delete CLI publisher & MoQ runtime dependencies**:
  - Delete `packages/cli/src/telemetry/host/` (`config.ts`, `exporter.ts`, `native.ts`, `publish.ts`, `sample.ts`), `registerHostMetrics` in `packages/cli/src/commands/telemetry.ts` and `main.ts`, `packages/protocol/src/host.ts`, and `packages/core/src/host-grant.ts`.
  - Remove `@moq/net` and `@moq/json` from `packages/cli/package.json` (and `packages/server/package.json` / root lockfile if no other package imports them; verify with `rg "@moq/" packages/`).
- **Delete server/dashboard MoQ live-host subscriber**:
  - Delete `packages/server/src/host-history.ts`, `packages/server/src/host-subscription.ts`, `packages/server/dashboards/hosts.ts`, `packages/server/dashboards/ui/live.ts`, and remove their routes/wiring in `packages/server/src/main.ts` and `packages/server/dashboards/`. Keep existing ClickHouse migrations intact (no destructive `DROP TABLE` needed).
- **Docs & tests**:
  - Delete `docs/host-metrics.md` (and remove links to it from `docs/telemetry.md` / `README.md`), `packages/cli/test/host-metrics.test.ts`, `packages/protocol/test/host.test.ts`, `packages/test-support/src/host-relay.ts`, `packages/server/test/host-subscription.test.ts`, `packages/server/test/host-history.test.ts`, and `packages/server/test/dashboard-hosts.test.ts`.
  - Verification: `just check`, `just test`, `bun install --frozen-lockfile` (updated `bun.lock`), and `server-skew` pass.

## Related

- [Contract the host-metrics wire to gate runs and cache savings once every sender has upgraded](/quest/m1/slim-quest/slim-host-metrics-and-sender.md) - contracts the remaining `/ingest/host-metrics` wire
