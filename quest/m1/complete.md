# [M] Complete loop

## Goal

Whenever a PR changes, the control plane gives it its next step, with no agent deciding which: `/quest-iterate` when it needs work and no decision (a conflict, failing checks, unaddressed findings, no counted review of its head, or a drop from the queue), `/quest-review` when its work is done, a prompt when it carries a decision, and a merge card when it is reviewed and green.
An answered prompt dispatches the iterate that applies it.
A PR whose checks or automated reviews are still running is left alone.
The dashboard shows each open PR's step and what it waits on, so a PR is never just sitting.

## Plan

Decided 2026-11-10 (maintainer, `/quest-plan`): ✅ a daemon, "the complete one would get blocked on decisions needed in the web UI" (rejected: a `/quest-complete` or `/quest-run` session per repository).
Only the PR waits on a person; the loop and every other PR keep moving.

- Port the rules from `/quest-run`'s pull request section and `/quest-complete` in kixel-ai/quest (`assets/skills/run.md`, `complete.md`), which already say what needs no decision. Leave out the standing pick: here every merge of code is a tap on its merge card (`src/cards.ts`), unless it is low and its paths are low paths, which merge on their own (`src/risk.ts`).
- A merge pick covers the PR until it lands or needs the person, as it does in `/quest-run`: a picked PR the queue drops for a conflict or failed checks is iterated and queued again without asking, and a new head that changes what the person saw summarized gets a new card.
- A queue drop that needs a fix runs a fixer brief (ported from `kixel-ai/quest`'s `assets/land-fix.md`, which retires with `quest land`) as a job, replacing host configuration's `quest-land-fixer@` unit (`nixos/`).
- An iterate that ends without changing the PR's head or state has stalled: it becomes a prompt with what the agent tried, rather than another iterate.
- Skip a PR another session holds, and offer to take over one whose hold has gone quiet by Quest's measure.
- An outside contributor's PR gets a prompt for the maintainer and never an automatic job, since a job would run its code with the person's access (`quest context`).

Tests: with a stub harness and a fake GitHub, a failing check dispatches one iterate and a second failure of the same head does not dispatch a second while the first runs; a finished PR is reviewed and then gets a card; a handed-back draft gets a prompt, and its answer dispatches an iterate carrying it; a picked PR dropped for a conflict is iterated and queued again with no new tap; an iterate that changes nothing becomes a prompt; a held PR is left alone; and a fork's PR starts no job.

## Required

- [Agent prompts](/quest/m1/prompts.md) - the prompts, briefs, and resumes this dispatches around
