# Review locally

Before you start, you need:

- Git 2.41 or later
- on Linux, `bwrap` (bubblewrap) and `socat` on `PATH` for [Claude Code's sandbox](review/sandbox.md#claude-codes-sandbox)
- a logged-in Claude Code, Codex, or Antigravity (`agy` 1.6.1 or later) for a writer's `XS`, `S`, or docs-only PR, and two of them for any guarded PR and any other `M` and up

`quest review` has other sessions review the checkout's committed and pushed branch before it is marked ready:

- [Levels and seats](review/seats.md): how a PR's size picks its reviewers, and when one is skipped or unavailable
- [Logins and gateways](review/providers.md): the credentials, gateways, and providers each reviewer uses
- [Rounds and findings](review/rounds.md): what a round reads, its score and severities, and `--responses`
- [The report, status, and record](review/report.md): what it prints, sets on GitHub, and sends to Kixel Quest, and its exit codes

Use `--size` to size an ad hoc PR or raise the review level. A request below the largest size
from the base quest, the PR's `## Models` record, planned quests, or earlier reviews exits 3.
Use `--responses` to address open findings. In an agent session, [resetting a review](review/rounds.md#resetting-a-review)
with open findings requires the user's explicit request. Some contributor security findings block resets even then.

Before each local branch review, including a repeat of a saved round, `quest review` checks the committed
head against the fetched base with `git merge-tree`. It leaves the checkout unchanged. Conflicts that
`quest resolve` can settle or the base's
`[land.generated]` can regenerate do not block review. For other conflicts, review lists the paths and exits
with code 3 before any reviewer runs. Merge the named base, resolve the conflicts, and review again.

This check skips named PR reviews and `quest review accept`. If a shallow clone lacks a common ancestor,
review warns that it cannot check for conflicts. Deepen the clone so Git can compute the review diff.
The check runs offline. If a partial clone lacks objects needed for the merge, fetch those objects
or use a full clone before reviewing. Review itself fetches the contents a partial clone lacks of the head,
the base and the commits between them, and refuses if it cannot.

### Claude Code's sandbox

[What confines a reviewer](review/sandbox.md), and [Claude Code's sandbox](review/sandbox.md#claude-codes-sandbox) in particular.

### Settling earlier findings

[How a later round settles the last one's findings](review/rounds.md#settling-earlier-findings).

## Review a contributor's PR

[`quest review <pr>`](review/contributors.md) reviews a PR without checking it out, and makes the security pass on it.

[`quest admit --probe`](gate.md) says whether each reviewing CLI can run on a host, with no model call.

## Audit a commit range

[`quest review range`](review/range.md) reviews two local commits without recording a PR status.

## Protected paths

[The paths](review/protected-paths.md) whose change always needs two reviewers.

## Accept open findings

[`quest review accept`](review/accept.md) records the maintainer’s decision on open findings.
Inside an agent session, `--user-asked` also requires `QUEST_USER_ASKED=1`.
