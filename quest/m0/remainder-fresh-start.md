# [S] A remainder PR starts fresh after its quest's earlier PR lands

## Goal

When a quest gets a new PR after an earlier PR for it landed, as a remainder does, the new PR's branch starts from the base branch with none of the earlier PR's commits, and `quest review` starts fresh state for it, so its first round counts as round 1.
Non-goal: replacing the round-3 checkpoint, which [stall detection](/quest/m0/advise-stop.md) owns.

## Plan

Decided 2026-11-30 (maintainer, `/quest-plan` from `/quest-run`): ✅ fix both halves in one quest (rejected: fix only review's state scoping; drop).

What happened: [#1061](https://github.com/kixel-ai/quest/pull/1061), the remainder of `quest/m0/telemetry/decisions.md`, stopped at `next decide` on its first review round.

- **Branch:** GitHub deleted the remote branch when [#1053](https://github.com/kixel-ai/quest/pull/1053) merged (`delete_branch_on_merge` is on), but the local branch `quest/m0/telemetry/decisions` outlived #1053's checkout at its last head 810a02e5. `quest start` for the remainder checked it out again, so #1061 carried every #1053 commit.
- **Review state:** `quest review` keeps rounds in `.git/quest/review/` per branch name. `holds()` in `src/cli/review.ts` keeps the state when the head descends from the last reviewed head and the base does not hold that head (`continued`), even when the saved state's PR differs from the current one. After a squash merge the base never holds the reviewed head, so #1053's seven rounds stayed and #1061's first round tripped the round-3 checkpoint. `savedRounds`' comment already says a later PR reusing the branch name keeps none of an earlier PR's rounds.

Recommendations, for the implementer:

- In `holds()`, a known PR that differs from the saved state's PR never holds it, whatever the ancestry.
- In `quest start`, treat a local branch of the quest's name whose PR merged, or that the base does not contain, as stale: start the branch from the base instead of checking it out. Refuse loudly rather than discard commits that no merged PR covers.

Tests: a quest whose first PR squash-merged, with its local branch left behind, starts a remainder whose branch holds no earlier commits; review state saved for PR A on a branch name is not reused for PR B on the same name, even when B's head descends from A's last reviewed head.
