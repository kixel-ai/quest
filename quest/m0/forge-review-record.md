# [S] Kixel Quest's forge reports a PR's review record and risk

## Goal

`quest status <pr>` read through Kixel Quest prints the same `review-record` and `risk` lines a GitHub read (`QUEST_FORGE=github quest status <pr>`) prints for that PR, instead of `-`.

## Plan

Found 2026-11-28 in a `/quest-run` of kixel-ai/rind: through Kixel Quest, every rind PR showed `review-record -` and `risk -`, some reads failed with HTTP 429, and `QUEST_FORGE=github quest status` showed the real record. `/quest-merge` and `/quest-run` read those lines to decide landability and standing picks, so the coordinator saw no PR as reviewed.

First reproduce on a rind PR with a `quest review` commit status and find which side drops it: `quest`'s forge client or Kixel Quest's `/forge/status` (kixel-ai/kixel.quest). If the cause lies with the Worker, this quest becomes a cross-repository follow-up there and `quest` only keeps a regression test. The 429 belongs to [forge-spent-reads](/quest/m0/forge-spent-reads.md) unless it comes from Kixel Quest's per-person budget.

## Related

- [Forge spent reads](/quest/m0/forge-spent-reads.md) - covers Kixel Quest's spent GitHub quota, not its per-person 429
