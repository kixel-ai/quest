# [S] Update contributor guidance for quest-land

## Goal

Update `CONTRIBUTING.md` for deterministic merges and regeneration, one unchanged retry on recognized runner faults or timeouts before any job starts, the 30-minute pause after setup faults on two different PRs on one runner within 30 minutes, and author handback. In Contributors in `assets/AGENTS.md`, name `quest-land` alongside `quest merge --land` and remove the retired fixer. Preserve contributor clearance. Verify the rendered guide against the skills.

## Plan

[The maintainer approved the skills](https://github.com/kixel-ai/quest/pull/1978#issuecomment-7677219460). On `landing-stopped`, `/quest-run`, `/quest-afk` and `/quest-yolo` dispatch `/quest-iterate` for repairs and requeue standing picks for up to two rounds per pick. Same-head `unreviewed` goes to `/quest-review`. Keep decision stops.

## Waiting

- Maintainer: Update the protected contributor instructions for the new watcher?
  - Update both files (Recommended) - align contributor guidance with the shipped skills.
  - Wait for the host switch - keep describing the current service until rollout.
