# [S] Agents mend a Caused by line the queue dropped a pick for

## Goal

When Kixel Quest's merge queue drops a pick with reason `caused_by`, because its `## Caused by` line names a culprit but no finder or one outside the guide's list, the agent running `/quest-run` sends the PR to `/quest-iterate` to fix the line, as it does after `changes_requested`, instead of handing it to the maintainer. `Reason` in `src/github/land.ts` names `caused_by`, and the run skill (`assets/skills/run.md`) lists it with the reasons whose pick holds.

## Plan

Decided 2026-11-28 (maintainer, /quest-plan from kixel.quest's /quest-run): ✅ planned (rejected: drop). This authorizes the edit to `assets/skills/run.md`. The queue already drops picks for it ([kixel-ai/kixel.quest#274](https://github.com/kixel-ai/kixel.quest/pull/274); kixel.quest's `quest/m0/insight/finder.md`, whose Waiting asks for this).

- `quest status` already prints any reason the hidden `<!-- quest land: <reason> -->` comment names under `landing-stopped`, so the type change only names it.
- Like every drop, the queue's refusal stands for the dropped head, so the mend takes a push and a new pick, as after `changes_requested`. Kixel Quest's finder quest plans re-admitting a pick on a description edit alone; this skill text holds either way.

Tests: none beyond typechecking; the skill's wording is the change.
