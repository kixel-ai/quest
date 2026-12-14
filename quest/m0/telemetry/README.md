# [S] Quest posts every session's telemetry to Kixel Quest

## Goal

Every `quest-*` skill session's telemetry reaches Kixel Quest through `quest`: session records, the routing decision behind each session, every review round and its findings' outcomes, decisions, and breakages (session transcripts stay local on each host).
Data for metrics and analysis lives in Kixel Quest's ClickHouse store; GitHub keeps what starting and landing a quest needs (`## Review` and `Implementer:` lines have left PR bodies for telemetry posts).
The [factory insight epic](/quest/m1/insight/README.md) and [visibility epic](/quest/m0/visibility/README.md) store and chart these posts. Sender and server use the same protocol package (`packages/core`).

## Plan

- Amended 2026-12-01 (maintainer, `/quest-plan`, see [visibility epic](/quest/m0/visibility/README.md)): posting uses static bearer tokens (distributed via secrets manager) instead of `quest login` OAuth, transcripts stay local on hosts (no server upload; amended 2026-12-08 to a default-off opt-in upload, which was [dropped](https://github.com/kixel-ai/quest/pull/1896#issuecomment-7677253967) on 2026-12-13 for private host-managed backups), and telemetry lands in self-hosted ClickHouse (`packages/server`) rather than the retired Cloudflare Worker.
- `## Review` and `Implementer:` lines already post to telemetry and `## Caused by` stays in the body. [Reviewer-flagged decisions](/quest/m1/review-decision-gate.md) go under `## Review` on writer PRs and in the existing review comment or handoff on contributor PRs to preserve clearance.
- Deploy a new or expanded server ingest handler before releasing a sender that depends on it.
- Client records preserve timed waits, gates, shell calls, and tool activity. Session records keep the legacy split field nullable during cutover.
- When all child quests close, verify end-to-end coverage in `packages/server/test/` (session record, routing decision, and review rounds reaching ClickHouse) before deleting this epic README.
