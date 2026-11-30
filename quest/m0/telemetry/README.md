# Quest posts every session's telemetry to Kixel Quest

## Goal

Every `quest-*` skill session's telemetry reaches Kixel Quest through `quest`: session records, the routing decision behind each session, every review round and its findings' outcomes, breakages, and, with the person's permission, transcripts.
Data for metrics and analysis lives in Kixel Quest; GitHub keeps what starting and landing a quest needs, so `## Review` and `Implementer:` lines leave PR bodies.
The [factory insight epic](/quest/m0/insight/README.md) stores, charts, and backfills these posts. Sender and Worker use the same protocol package.

## Plan

- Posting uses `quest login` with a GitHub identity.
- `## Review` and `Implementer:` lines become posts. `## Caused by` stays in the body.
- Deploy a new or expanded Worker reader before releasing a sender that depends on it.
- Client records preserve timed waits, gates, shell calls, and tool activity. Session records keep the legacy split field nullable for deployed readers.

This epic owns the end-to-end test against a local Worker. Start a session
with `quest agent`, run `quest review`, end the session, and check its
record, routing decision, and rounds reach the Worker.
