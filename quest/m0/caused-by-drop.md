# [S] Agents mend a Caused by line the queue dropped a pick for

## Goal

When Kixel Quest's merge queue drops a pick with reason `caused_by`, because its `## Caused by` line names a culprit but no finder or one outside the guide's list, the agent running `/quest-run` fixes that line in the PR's description itself and runs `/quest-merge` again on the same head under the pick that stands, instead of handing it to the maintainer. `Reason` in `src/github/land.ts` names `caused_by`, and the run skill (`assets/skills/run.md`) says how to handle it.

## Plan

Decided 2026-11-28 (maintainer, /quest-plan from kixel.quest's /quest-run): ✅ planned (rejected: drop). This authorizes the edit to `assets/skills/run.md`. The queue already drops picks for it ([kixel-ai/kixel.quest#274](https://github.com/kixel-ai/kixel.quest/pull/274); kixel.quest's `quest/m0/insight/finder.md`, whose Waiting asks for this).

- `quest status` already prints any reason the hidden `<!-- quest land: <reason> -->` comment names under `landing-stopped`, so the type change only names it.
- The mend needs no push: the queue admits a fresh pick of the dropped head, since a new auto-merge time is a new pick (`src/queue.ts` in kixel-ai/kixel.quest), so the agent edits the description and runs `/quest-merge` again on the same head. It does not send the PR to `/quest-iterate`, which stops when it cannot push to the PR's branch (`assets/skills/iterate.md`), as on a contributor's fork, though the description is still editable there. Kixel Quest's finder quest plans re-admitting a dropped pick on the edit alone; this skill text holds either way.

Tests: none beyond typechecking; the skill's wording is the change.
