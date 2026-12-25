# Accept open findings

`--accept <reason>` records acceptance of the findings the
head's last rounds left open, as when the maintainer sides with the author. It needs the `QUEST_USER_ASKED=1` prefix attesting that the user
picked acceptance, and is a usage error without it. It
runs no reviewer: it repeats each reviewer's last round of
the last reviewed diff against this base, sets the `quest review` status to
`success` with `findings accepted`, and queues the rounds with each finding
deferred for the given reason on every PR holding it. It is a usage error when no round
reviewed that diff, when a level that needs a second reviewer lacks its
round, when a round not run alone under `--harness` ran at a lower level than
the head needs, as after a resize or a lone `--harness` run that raised the
level, which takes another review, or when there is no open finding. A lone `--harness` run cannot stand in for the level's first seat.

After a base merge, `--accept` can attest the merged head directly. The
rounds stay on the reviewed commit and the merged head records their reuse. The last
rounds must meet the current review level, and each changed path must have
the same mode and object ID on both sides of the diff as before. The base
instructions and `REVIEW.md` must also match. Reviewers do not read a writer's
PR body, so editing `## Waiting` or `## Validation` does not invalidate their
rounds. A contributor's new head needs its own security pass on the current
PR body. If these checks fail, nothing is
accepted. Review the same target again, passing `--responses <file>` for
open findings.

`--accept` takes no option that would run or reset a round. Its status goes
first, so a token that cannot push records nothing, printing `next stop` and
exiting 1.
