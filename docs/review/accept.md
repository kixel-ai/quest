# Accept open findings

`quest review accept [pr] --reason <text> --user-asked` records acceptance of the findings the
head's last rounds left open, as when the maintainer sides with the author. `--user-asked` attests that the user
picked acceptance. In an agent session it also requires `QUEST_USER_ASKED=1`.
`--orchestrator` accepts as the coordinator only when the base's `quest.toml` sets `[repo] decisions = "orchestrator"` (and is refused on contributor PRs, PRs with open `Security pass:` findings or tripped `trust_boundary` or `irreversible` Ask first gates, PRs that [drop a quest unfinished](../pull-requests/own.md#dropped-quests), PRs changing protected paths, `CODEOWNERS`, `quest.toml`, or agent rules, or any PR into a base that [guards every review](seats.md)). Leaving both out is a usage error. A checkout's own acceptance is for the PR into origin's default branch, so
name a PR into any other. It
runs no reviewer: it repeats each reviewer's last round of
the last reviewed diff against this base, sets the `quest review` status to
`success` with `findings accepted`, and queues the rounds with each finding
deferred for the given reason on every PR holding it. It is refused when no round
reviewed that diff, when a level that needs a second reviewer lacks its
round, when a round not run alone under `--harness` ran at a lower level than
the head needs, as after a resize or a lone `--harness` run that raised the
level, which takes another review, or when there is no open finding. Rounds that ran at `--size` are held to that size. A lone `--harness` run cannot stand in for the level's first seat.

After a base merge, `quest review accept` can attest the merged head directly. The
rounds stay on the reviewed commit and the merged head records their reuse. The last
rounds must meet the current review level, and each changed path must have
the same mode and object ID on both sides of the diff as before. The base
instructions and `REVIEW.md` must also match. Reviewers do not read a writer's
PR body, so editing `## Waiting` or `## Validation` does not invalidate their
rounds. A contributor's new head needs its own security pass on the current
PR body. If these checks fail, nothing is
accepted. Review the same target again, passing `--responses <file>` for
open findings.

Its status goes
first, so a token that cannot push records nothing, printing `next stop` and
exiting 1.
