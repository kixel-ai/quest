# [S] Kixel Quest's forge reports a PR's review record and risk

## Goal

`quest status <pr>` read through Kixel Quest prints the same `review-record` and `risk` lines a GitHub read (`QUEST_FORGE=github quest status <pr>`) prints for that PR, instead of `-`.

## Plan

Found 2026-11-28 in a `/quest-run` of kixel-ai/rind: through Kixel Quest, every rind PR showed `review-record -` and `risk -`, some reads failed with HTTP 429, and `QUEST_FORGE=github quest status` showed the real record. `/quest-merge` and `/quest-run` read those lines to decide landability and standing picks, so the coordinator saw no PR as reviewed.

Reproduced on [rind's warm edit-to-test PR](https://github.com/kixel-ai/rind/pull/1209). GitHub reports a current local review and medium risk for head `b15d7ba9d818ff8b20b0b6601772c9a8be17d20a`. Kixel Quest's raw `/forge/status` answer for that head has null in both fields.

The Worker replaces the GitHub status's attestation with an uploaded-run lookup on both the live and indexed paths. The Worker follow-up restores parity for GitHub-backed PRs. Quest's regression test asserts the lines from an attested forge response, including when the review is stale and had no local reviewer.

## Waiting

- kixel-ai/kixel.quest: Ship GitHub review-record and risk parity in the live and indexed `/forge/status` answers. Verify by comparing plain `quest status` with `QUEST_FORGE=github quest status` on a PR with a passing commit status and no uploaded run.

## Related

- [Forge spent reads](/quest/m0/forge-spent-reads.md) - covers Kixel Quest's spent GitHub quota, not its per-person 429
