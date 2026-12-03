# [M] Iterate routing reads writers from Kixel Quest, replacing Implementer lines

## Goal

The skills stop writing `Implementer:` lines, and whatever read them (iterating on the writer's model, keeping a reviewer no weaker than the writer's model, an armed PR's iterates keeping their cohort after a resize) reads per-PR writer attribution from Kixel Quest's ClickHouse read-only query endpoint (`POST /api/query`, typed in `packages/core`) instead of `/forge`.
`## Models` keeps its `Size:` line, which starting and reviewing need.

## Plan

Decided 2026-12-03 (maintainer, /quest-run): ✅ Fold [issue 1237](https://github.com/kixel-ai/quest/issues/1237) (rejected: Close). Fold exact sibling attribution into the writer cutover because same-turn review still needs to identify its invoking child. [Maintainer decision](https://github.com/kixel-ai/quest/pull/1306#issuecomment-7367211419)

Decided in the [epic](/quest/m0/telemetry/README.md): ✅ `Implementer:` lines become posts. Split out of the sessions quest ([kixel-ai/quest#1083](https://github.com/kixel-ai/quest/pull/1083)) on 2026-11-27 (agent's choice), so records carry the routing decision, an arm's cohort included, before anything stops writing the line that holds them today. (Amended 2026-11-29: the `advisor-2026-11` trial ended and `quest agent --advisor` was deleted, so live advisor routing is dropped; keep historical `advisor` parsing in `quest usage`. Amended 2026-12-01 in [visibility epic](/quest/m0/visibility/README.md): read writer attribution from ClickHouse via `POST /api/query` with `QUEST_QUERY_TOKEN` rather than the retired `/forge` proxy.)

- An iterate queries ClickHouse's read-only endpoint (`POST /api/query`) to route to the model with the largest share of the PR's writing cost, skipping a null model. An armed writer's iterates run its recorded cohort while that cohort runs.
- A writer can push and run `/quest-review` before its Stop hook queues the session record. Review uses the invoking child’s trusted identity to read its latest turn’s model and effort directly from its transcript, then counts the stronger of that writer and the one ClickHouse reports. Keep writing `Implementer:` lines until a test covers same-turn review by concurrent siblings.
- Use the same trusted identity in the public `quest implementer` command while it ships. Verify that simultaneous calls from two Claude children under one parent each report their own writer, and that a Codex thread started from Claude Code, which inherits `CLAUDE_CODE_SESSION_ID`, reports the Codex writer, preserving the command’s spend-based model and effort. Remove the pending-call heuristic introduced in [PR 1169](https://github.com/kixel-ai/quest/pull/1169). If either path retains the host-wide `token-max sessions --since` scan, measure it before optimizing. [Issue 1237](https://github.com/kixel-ai/quest/issues/1237)
- If the writer cohort is still drawing or awaiting readout, verify `quest usage` keeps each enrolled PR in its original arm with its effort across the cutover, including PRs enrolled through `Implementer:` lines that iterate through session records.
- Update the guide (`assets/AGENTS.md`'s iterate routing), `assets/CONTEXT.md`'s `## Models` rule, and the run, iterate, and review skills; the epic's decision is the maintainer's request for that work.

Tests: an iterate routes to the writer Kixel Quest reports; a review run in the turn that pushed the head, before the session's record is sent, avoids models weaker than that session's and keeps its model eligible, including when two concurrent Claude children under one parent each review their own head; an armed PR's iterate after a resize keeps its cohort; no skill writes an `Implementer:` line.

Verify the same-turn case when the latest pair is complete but the priced most-spend pair lacks effort. Review needs the latest pair without the `Implementer:` spend validation. If the [sibling attribution draft](https://github.com/kixel-ai/quest/pull/1306) lands first, keep both cases in the same reader and test. [Retrospective](https://github.com/kixel-ai/quest/issues/1238)

## Waiting

- ClickHouse ingest rollout: [the ingest server](https://github.com/kixel-ai/quest/pull/1258) writes session records into `sessions`, whose `v_session_pulls` view gives per-PR writer attribution (model, effort, arm, cohort) through `quest query` so `packages/cli` reads writers from `kixel.quest` without `/forge`.

## Closes

- [#1237](https://github.com/kixel-ai/quest/issues/1237)
