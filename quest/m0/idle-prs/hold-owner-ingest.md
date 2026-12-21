# [S] Accept PR hold owners on the ingest server

## Goal

The visibility server stores which agent session took each PR hold and whether the host that took it has since reported that session's process gone, so a CLI can tell a dead hold from one that may be live.

Non-goals: sending owners from the CLI, or making ClickHouse authoritative for holds. The `quest:active` label stays the hold.

## Plan

Decided 2026-12-21 (maintainer, `/quest-plan`): ✅ record the session behind each hold (rejected: showing only the hold's age).

- Add a `holds` ingest entry and table: repository ID, PR number, hold key, harness, session, host, the time the session took or continued the hold, and a nullable `gone_at`. The host and person come from the authenticated sender.
- The key is the label's timeline event ID, or the claim commit SHA for a starter hold, which `quest start` creates without a label.
- One hold can pass between sessions, since a coordinator hands its token to a worker. Keep a row per key and session. The newest row owns the hold, and `gone_at` marks only the session it names, posted from that session's host.
- Add a view with each key's newest owner. A null `gone_at` means unknown, never alive.
- Do not derive this from `heartbeats.ended`. `noteStops` in `packages/cli/src/send.ts` fills it on every Stop, so it names sessions that only finished a turn.
- Expand first: list the entry under `Unsent` in `packages/server/test/wire.ts` so `server-skew` passes.
- Store owners on the server rather than in a PR comment, which would publish host names and session IDs on public repositories.
- Verification: ClickHouse tests for a taken, handed-off, gone, and re-held PR, a starter hold, an earlier owner reported gone after a handoff, posts arriving out of order, and a `gone_at` from another host being refused.
