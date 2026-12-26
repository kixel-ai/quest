# Review locally

Before you start, you need:

- Git 2.41 or later
- on Linux, `bwrap` (bubblewrap) and `socat` on `PATH` for [Claude Code's sandbox](review/sandbox.md#claude-codes-sandbox)
- a logged-in Claude Code or Codex for a writer's `XS`, `S`, or docs-only PR, and both for any guarded PR and any other `M` and up outside the single-seat pilot

`quest review` has other sessions review the checkout's committed and pushed branch before it is marked ready:

- [Levels and seats](review/seats.md): how a PR's size picks its reviewers, and when one is skipped or unavailable
- [Logins and gateways](review/providers.md): the credentials, gateways, and providers each reviewer uses
- [Rounds and findings](review/rounds.md): what a round reads, its score and severities, and `--responses`
- [The report, status, and record](review/report.md): what it prints, sets on GitHub, and sends to Kixel Quest, and its exit codes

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
