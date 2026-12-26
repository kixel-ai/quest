# [S] Extract and send Claude resume lineage on /ingest/records

## Goal

Extract an explicit Claude resume-lineage identifier from the transcript files `Session.files` already lists (without modifying frozen `token-max`) and send it as `resumeLineage` on `/ingest/records` once `kixel.quest` runs the updated server parser and migration, closing [kixel-ai/quest#2658](https://github.com/kixel-ai/quest/issues/2658) cleanly under `tests.server-skew`.

Non-goals: modifying `kixel-ai/token-max` (frozen per [kixel-ai/quest#2358](https://github.com/kixel-ai/quest/issues/2358)), overloading `parent`, or changing `v_sessions`'s partition logic (owned by [claude-resume-lineage-server.md](/quest/m1/claude-resume-lineage-server.md)).

## Plan

Decided 2026-12-26 (maintainer, `/quest-import`): ✅ extract an explicit Claude resume-lineage ID from the transcript on the sender into `SessionRecord` without modifying frozen `token-max`, landed after the server accepts `resumeLineage` so `tests.server-skew` passes and no host receives HTTP 400.

Implementation:

- **Verify real Claude Code transcript behavior (`packages/cli/src/telemetry/session-logs.ts`)**:
  - Verify against real/sanitized Claude Code JSONL transcripts — including resumed copies, two fresh parallel sessions, AND a forked Claude session — which stable identifier is preserved across resumed copies while differing across fresh top-level sessions (e.g., the first message `uuid` in the session's primary JSONL file from `Session.files`, skipping non-message metadata lines if any). Confirm forked transcripts' behavior against the `(start, resume_lineage)` partition in `v_sessions`.
- **Extract and send `resumeLineage` (`packages/cli/src/telemetry/session-logs.ts`, `packages/cli/src/telemetry/send.ts`, `packages/cli/src/telemetry/records.ts`)**:
  - Stream only the prefix needed via `eachLine` (`packages/cli/src/telemetry/session-logs.ts`) for top-level Claude sessions (`harness === "claude"` and `parent === null`), leaving `resumeLineage` omitted/`null` for sub-agents, non-Claude harnesses, or transcripts without a valid identifier.
  - Populate `resumeLineage` on emitted `SessionRecord`s and move `resumeLineage` out of `Unsent` in `packages/server/test/wire/` so canonical wire fixtures exercise it end-to-end under `tests.server-skew`.
- **Tests (`packages/cli/test/`, `packages/server/test/skew.test.ts`)**:
  - Add CLI unit tests covering: copied resumed Claude transcript yields identical `resumeLineage`; two fresh parallel transcripts with identical first timestamp yield distinct `resumeLineage` values; forked transcript fixture matches verified behavior; non-Claude and sub-agent sessions omit `resumeLineage`; malformed/partial leading lines fail safely.
  - Run `just check` (including `server-skew`) and `just test`.

## Required

- [Accept and store Claude resume lineage in ClickHouse and v_sessions](/quest/m1/claude-resume-lineage-server.md) - server parser, ClickHouse column, and `v_sessions` partition must land first

## Waiting

- kixel-ai/quest: `kixel.quest` server deployed with [claude-resume-lineage-server.md](/quest/m1/claude-resume-lineage-server.md) so `POST /ingest/records` accepts `resumeLineage` without HTTP 400 (verify via deployed server version / commit on `kixel.quest`)

## Closes

- [#2658](https://github.com/kixel-ai/quest/issues/2658)

## Related

- [kixel-ai/quest#2694](https://github.com/kixel-ai/quest/issues/2694) - `pages-models.test.ts` efficiency flake triggered by same-millisecond `v_sessions` collapse
- [kixel-ai/quest#2358](https://github.com/kixel-ai/quest/issues/2358) - future `token-max` session-reading migration
