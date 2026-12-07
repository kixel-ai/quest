# [XS] Deploy the self-hosted kixel.quest and verify it end to end

## Goal

End-to-end verification confirms: the stateless B2 cache Worker serves `nix.kixel.quest`, `kixel.quest/mbx/*`, and `kixel.quest/tasks/*` with zero D1/DO bindings; the self-hosted ClickHouse server ingests CLI, CI, webhook, and `quest land` events with historical R2 data backfilled; `quest query` answers standalone SQL against curated views in milliseconds; the web UI renders quests, milestones, costs, model routing, escaped bugs, and CI/host metrics behind Cloudflare Access and the maintainer has tried them; and the legacy Cloudflare D1/DO Worker is retired.

## Plan

Split 2026-12-06 from the [visibility epic](/quest/m0/visibility/README.md)'s own `## Waiting` ([kixel-ai/quest#1483](https://github.com/kixel-ai/quest/issues/1483)): a wait on an epic README holds every child, and the dashboard check needs live webhook data that only arrives after the [webhook cutover](/quest/m0/visibility/webhooks.md), which a child of that epic's forwarding removal ([kixel-ai/quest#1508](https://github.com/kixel-ai/quest/pull/1508)) unblocked, so the waits sit on this last child, which requires the Worker retirement and with it that cutover.

Once both waits clear, a PR records what was checked and deletes this quest and the epic README, closing [#1264](https://github.com/kixel-ai/quest/issues/1264).

## Waiting

- Host configuration: deploy ClickHouse, the `kixel.quest` visibility server, Cloudflare Tunnel + Cloudflare Access (GitHub org policy on UI routes and Access Bypass on `/webhooks/github`, `/ingest/*`, `/api/query`, `/mbx/*`, and `/tasks/*`), scheduled ClickHouse backups to Backblaze B2, and static bearer tokens on the self-hosted server and workstations; confirm `https://kixel.quest` serves from the tunnel.
- Maintainer (action): once `https://kixel.quest` serves behind Cloudflare Access, try the overview, routing, quality, and operations pages with live data on desktop and mobile: check a quest and its claim, trace one cross-repository fix back to its culprit, and compare a chart with its `quest query` command under matching filters and time bounds. File what makes the dashboards hard to use as issues; verified once those issues are filed or none are needed. Whether and where to announce them stays the maintainer's call, outside this epic. Folded in at `/quest-import` (2026-12-03, maintainer) since the epic's end-to-end verification already covers the UI behind Access.

## Required

- [Retire the legacy Cloudflare D1/DO Worker](/quest/m0/visibility/retire-cf-worker.md) - the last step the verification covers; it requires the webhook cutover and R2 backfill
