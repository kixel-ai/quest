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

Issue [1237](https://github.com/kixel-ai/quest/issues/1237) affects the local same-turn reader that survives the cutover. From [PR 1169](https://github.com/kixel-ai/quest/pull/1169), `sessionWriter` searches all pending sibling calls and throws when two Claude children are active. It also calls `token-max sessions --since` before filtering locally. Time and measure input read on a busy history before claiming a performance regression; the reported 15 GiB is an estimate. Verify simultaneous sibling calls from separate worktrees select their own priced model and effort and that the same-turn review gets the latest pair.

## Waiting

- Maintainer: For issue [1237](https://github.com/kixel-ai/quest/issues/1237), where should concurrent sibling attribution be repaired?
  - Fold into the existing writer cutover (Recommended) - The local same-turn reader survives the removal of Implementer lines and needs exact identity.
  - Plan an independent fix now - Current writers benefit sooner but the same reader must be verified again at cutover.
  - Close - Continue hand-writing ambiguous lines until the cutover.
- Maintainer: For issue [1237](https://github.com/kixel-ai/quest/issues/1237), should the writer lookup change how token-max selects transcripts?
  - Measure first and narrow only if costly (Recommended) - Verify elapsed time and bytes read, then compare a supported session selector with identical pricing.
  - Limit scope to attribution - A targeted sibling fix could ship without investigating the reported scan.

- ClickHouse ingest rollout: [the ingest server](https://github.com/kixel-ai/quest/pull/1258) writes session records into `sessions`, whose `v_session_pulls` view gives per-PR writer attribution (model, effort, arm, cohort) through `quest query` so `packages/cli` reads writers from `kixel.quest` without `/forge`.

## Closes

- [#1237](https://github.com/kixel-ai/quest/issues/1237)
