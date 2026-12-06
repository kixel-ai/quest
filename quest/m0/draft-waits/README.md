# Draft and wait visibility at scale

## Goal

Eliminate draft-PR pileups and blind spots at 100+ open PRs by giving `/quest-run` single-call visibility into every open PR's draft, wait, hold, and merge state, flagging cleared or malformed `## Waiting` items automatically, and preventing agents from claiming quests already blocked by `## Waiting`.

Non-goals: `kixel.quest` web UI changes, unattended merging, or cleaning up existing open drafts in downstream repositories.

## Plan

Decided 2026-12-06 (maintainer, `/quest-plan`, after `moq-dev/moq.pro` accumulated 120 open drafts — ~50 from claiming already-waiting quests, 4 un-waited/stale-held drafts missed when per-PR `quest status` didn't scale, and ~20 rotting on already-merged PRs or expired outages):

- **Goal.** ✅ Plan CLI/tooling fixes across `quest unblocked`/`quest start`, `quest pr list`, and `quest waiting` alongside the immediate `assets/skills/run.md` fix (rejected: bulk PR visibility + waiting-quest guard only; drop).
- **Milestone.** ✅ `m0`: active orchestration breakage causing stalled draft PR pileups and missed PRs across repositories.
- **Immediate skill fix.** ✅ Land the `assets/skills/run.md` fix separately in [kixel-ai/quest#1472](https://github.com/kixel-ai/quest/pull/1472) while these CLI quests land independently (rejected: holding the skill fix for the CLI quests).

This epic finishes once all three CLI quests land and `/quest-run` uses their outputs directly with no manual `gh pr list` fallback.
