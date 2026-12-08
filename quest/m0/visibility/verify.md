# [XS] Deploy the self-hosted kixel.quest and verify it end to end

## Goal

End-to-end verification confirms: the stateless B2 cache Worker serves `nix.kixel.quest`, `kixel.quest/mbx/*`, and `kixel.quest/tasks/*` with zero D1/DO bindings; the self-hosted ClickHouse server ingests CLI, CI, webhook, and `quest land` events with historical R2 data backfilled; `quest query` answers standalone SQL against curated views in milliseconds; the provisioned Grafana dashboards (Overview with ingestion health, Cost & Routing, Bugs & Follow-ups, Ops sub-dashboards, PR Detail, and lifecycle/post-dismissal/`rulesVersion` panels) render live ClickHouse data behind Cloudflare Access and `packages/server`'s JWT-verifying reverse proxy and the maintainer has tried them; and the legacy Cloudflare D1/DO Worker is retired.

## Plan

Split 2026-12-06 from the [visibility epic](/quest/m0/visibility/README.md)'s own `## Waiting` ([kixel-ai/quest#1483](https://github.com/kixel-ai/quest/issues/1483)): a wait on an epic README holds every child, and the dashboard check needs live webhook data that only arrives after the [webhook cutover](/quest/m0/visibility/webhooks.md), which the forwarding removal ([kixel-ai/quest#1508](https://github.com/kixel-ai/quest/pull/1508)) unblocked, so the waits sit on this last child, which requires the Worker retirement and with it that cutover.

Amended 2026-12-07 (maintainer, `/quest-plan` fixing `kixel.quest`'s visual quality and switching to Grafana): ✅ cut DNS and webhooks over first without blocking on the Grafana switch, while requiring the `m0` Grafana dashboards and stats quests here so end-to-end verification checks the provisioned Grafana dashboards behind Cloudflare Access before closing `#1264` (rejected: holding DNS cutover on UI polish; keeping custom Hono HTML/CSS UI; deferring to `m1`).

Once both waits clear, a PR records what was checked and deletes this quest and the epic README, closing [#1264](https://github.com/kixel-ai/quest/issues/1264).

## Waiting

- Host configuration: finish cutting `https://kixel.quest` over to the self-hosted server's Cloudflare Tunnel behind Cloudflare Access (GitHub org policy on UI routes and Access Bypass on `/webhooks/github`, `/ingest/*`, `/api/query`, `/mbx/*`, and `/tasks/*`), provision declarative `services.grafana` with `grafana-clickhouse-datasource` behind `packages/server`'s `GRAFANA_URL` reverse proxy, verify scheduled ClickHouse backups to Backblaze B2, and roll out static bearer tokens on hosts and workstations; confirm `https://kixel.quest` serves from the tunnel.
- Maintainer (action): once `https://kixel.quest` serves the provisioned Grafana dashboards behind Cloudflare Access, try the Overview (including ingestion health), Cost & Routing, Bugs & Follow-ups, Ops sub-dashboards, and PR Detail dashboards with live data on desktop and mobile: check a quest and its claim, trace one cross-repository fix back to its culprit, and compare a panel (via Grafana's Query inspector) against an equivalent `quest query` command under matching filters and time bounds. The post-dismissal escape panel may render empty here until [advise-stop-sender.md](/quest/m0/advise-stop-sender.md) starts posting `review_runs.disputes` (its view is covered by seeded tests, and live dispute verification stays with that sender). File what makes the dashboards hard to use as issues; verified once those issues are filed or none are needed. Whether and where to announce them stays the maintainer's call, outside this epic. Folded in at `/quest-import` (2026-12-03, maintainer) since the epic's end-to-end verification already covers the UI behind Access.

## Required

- [Retire the legacy Cloudflare D1/DO Worker](/quest/m0/visibility/retire-cf-worker.md) - the cutover step verification covers; it requires the webhook cutover and R2 backfill
- [Surface ingestion freshness and host coverage health on Overview](/quest/m0/visibility/ingestion-health.md) - verifies live host coverage and stream freshness in Grafana Overview
- [Add PR wall-clock waterfall, post-dismissal escape, and rulesVersion delta views](/quest/m0/visibility/lifecycle-and-rules-metrics.md) - brings in the provisioned Grafana dashboards, PR Detail drill-down, and lifecycle/post-dismissal/`rulesVersion` panels before closing `#1264`
