# Draft and wait visibility at scale

## Goal

Eliminate draft-PR pileups and blind spots at 100+ open PRs by giving `/quest-run` single-call visibility into every open PR's draft, wait, hold, and merge state, flagging cleared or malformed `## Waiting` items automatically, and preventing agents from claiming quests already blocked by `## Waiting`.

Non-goals: `kixel.quest` web UI changes, unattended merging, or cleaning up existing open drafts in downstream repositories.

## Plan

This epic finishes once all three CLI quests land and `/quest-run` uses their outputs directly with no manual `gh pr list` fallback. Cross-quest planning decisions are recorded in the planning PR (`## Decisions`), and the immediate `assets/skills/run.md` fix ships separately in [kixel-ai/quest#1472](https://github.com/kixel-ai/quest/pull/1472).
