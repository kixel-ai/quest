# Quest posts every session's telemetry to Kixel Quest

## Goal

Every `quest-*` skill session's telemetry reaches Kixel Quest through `quest`: session records, the routing decision behind each session, every review round and its findings' outcomes, decisions, and breakages (session transcripts stay local on each host unless it opts in to [uploading them](/quest/m1/transcript-upload.md)).
Data for metrics and analysis lives in Kixel Quest's ClickHouse store; GitHub keeps what starting and landing a quest needs, so `## Review` and `Implementer:` lines leave PR bodies.
The [factory insight epic](/quest/m0/insight/README.md) and [visibility epic](/quest/m0/visibility/README.md) store and chart these posts. Sender and server use the same protocol package (`packages/core`).

## Plan

- Amended 2026-12-01 (maintainer, `/quest-plan`, see [visibility epic](/quest/m0/visibility/README.md)): posting uses static bearer tokens (distributed via secrets manager) instead of `quest login` OAuth, transcripts stay local on hosts (no server upload; amended 2026-12-08 to a default-off [opt-in upload](/quest/m1/transcript-upload.md)), and telemetry lands in self-hosted ClickHouse (`packages/server`) rather than the retired Cloudflare Worker.
- `## Review` and `Implementer:` lines become posts. `## Caused by` stays in the body.
- Deploy a new or expanded server ingest handler before releasing a sender that depends on it.
- Client records preserve timed waits, gates, shell calls, and tool activity. Session records keep the legacy split field nullable during cutover.

This epic owns the end-to-end test against a local ingest server + ClickHouse. Start a session
with `quest agent`, run `quest review`, end the session, and check its
record, routing decision, and rounds reach ClickHouse.
