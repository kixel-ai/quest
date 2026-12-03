# [M] Iterate routing reads writers from Kixel Quest, replacing Implementer lines

## Goal

The skills stop writing `Implementer:` lines, and whatever read them (iterating on the writer's model, keeping a reviewer no weaker than the writer's model, an armed PR's iterates keeping their cohort after a resize) reads per-PR writer attribution from Kixel Quest's ClickHouse read-only query endpoint (`POST /api/query`, typed in `packages/core`) instead of `/forge`.
`## Models` keeps its `Size:` line, which starting and reviewing need.

## Plan

Decided in the [epic](/quest/m0/telemetry/README.md): ✅ `Implementer:` lines become posts. Split out of the sessions quest ([kixel-ai/quest#1083](https://github.com/kixel-ai/quest/pull/1083)) on 2026-11-27 (agent's choice), so records carry the routing decision, an arm's cohort included, before anything stops writing the line that holds them today. (Amended 2026-11-29: the `advisor-2026-11` trial ended and `quest agent --advisor` was deleted, so live advisor routing is dropped; keep historical `advisor` parsing in `quest usage`. Amended 2026-12-01 in [visibility epic](/quest/m0/visibility/README.md): read writer attribution from ClickHouse via `POST /api/query` with `QUEST_QUERY_TOKEN` rather than the retired `/forge` proxy.)

- An iterate queries ClickHouse's read-only endpoint (`POST /api/query`) to route to the model with the largest share of the PR's writing cost, skipping a null model. An armed writer's iterates run its recorded cohort while that cohort runs.
- A writer often pushes and runs `/quest-review` in the same turn, before its Stop hook queues the session's record, so the `writers` read cannot know that writer yet: review also reads the running session's own writer from its local record (the latest turn's model and effort, `latest` from `sessionWriter` in `packages/cli/src/implementer.ts`, the reader behind `quest implementer`) and counts the stronger of the two, and the skills keep writing `Implementer:` lines until a test covers that same-turn path.
- If the writer cohort is still drawing or awaiting readout, verify `quest usage` keeps each enrolled PR in its original arm with its effort across the cutover, including PRs enrolled through `Implementer:` lines that iterate through session records.
- Update the guide (`assets/AGENTS.md`'s iterate routing), `assets/CONTEXT.md`'s `## Models` rule, and the run, iterate, and review skills; the epic's decision is the maintainer's request for that work.

Tests: an iterate routes to the writer Kixel Quest reports; a review run in the turn that pushed the head, before the session's record is sent, avoids models weaker than that session's and keeps its model eligible; an armed PR's iterate after a resize keeps its cohort; no skill writes an `Implementer:` line.

The local same-turn review read needs to identify the invoking Claude child. The reader introduced in [PR 1169](https://github.com/kixel-ai/quest/pull/1169) looks for a unique pending `quest implementer` call, which is ambiguous when siblings call it together and does not identify a pending review call. Use trusted child identity for the new review path and exercise concurrent children before dropping the lines. Remove the pending-call heuristic as its last caller goes away. Prefer reading the identified transcript’s latest turn directly. The reported 15 GiB for `token-max sessions --since` is unmeasured, so measure only if that scan survives on the review path. [Issue 1237](https://github.com/kixel-ai/quest/issues/1237)

## Waiting

- Maintainer: Plan or close exact sibling attribution in the writer cutover? [Issue 1237](https://github.com/kixel-ai/quest/issues/1237)
  - Plan (Recommended) - Fold into the existing cutover because same-turn review still needs exact child identity.
  - Close - The command that exposes the ambiguity is being retired, the scan cost is unmeasured, and no same-turn review misroute has been shown.
- ClickHouse ingest rollout: [the ingest server](https://github.com/kixel-ai/quest/pull/1258) writes session records into `sessions`, whose `v_session_pulls` view gives per-PR writer attribution (model, effort, arm, cohort) through `quest query` so `packages/cli` reads writers from `kixel.quest` without `/forge`.

## Closes

- [#1237](https://github.com/kixel-ai/quest/issues/1237)
