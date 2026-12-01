# [S] Quest usage counts other hosts' sessions whose checkout is gone

## Goal

`quest usage --ssh` counts another host's session after its checkout is deleted, taking the session's repository from where it started rather than re-resolving the deleted path, so a repository's totals don't drop as worktrees are cleaned up on any host.

## Plan

Found 2026-11-24 in the earlier change: kixel-ai/quest#831's session, costed at $10.411062 by both Kixel Quest and token-max, was missing from `quest usage` because its worktree had been deleted. Kept by the maintainer at #262's merge pick. It matters more since the host-configuration change deletes worktrees idle a day on every host.

Measured 2026-11-28 by the agent audit in [routing evidence](/quest/m0/routing-evidence/README.md): of about $67k of spend since 2026-11-01 on the maintainer's hosts but the laptop, `quest usage` traced about $12.6k (19%) to a PR across eight repositories. On the busiest agent host, sessions with no resolved repository held 86% of Claude spend, every one with a deleted checkout and a recorded branch. 43% of merged non-bot PRs had any session cost attributed.

- Decided 2026-12-01 (maintainer, `/quest-run`, [kixel-ai/quest#1129](https://github.com/kixel-ai/quest/pull/1129#issuecomment-7301567128)): ✅ keep this quest, narrowed to `--ssh` hosts (rejected: delete it, leaving other hosts to Kixel Quest's reports).
- Decided 2026-11-28 (maintainer, `/quest-plan`): ✅ wait for sessions (rejected: a stopgap matching a session with no repository by its recorded branch against the reported PRs' head branches, deleted once sessions lands).
- The first-request change made the session-start hook keep each session's checkout remotes and branch under `$XDG_STATE_HOME/quest/started` on its host, which `quest usage` and the sender read for this host's sessions (`StartedOf` in `packages/cli/src/usage.ts`). A session read with `--ssh` still resolves only through token-max, since its start is kept on the other host.
- Recommended: read the other host's starts over the same SSH connection (or from Kixel Quest's store, whose records name the repository and PR), and keep the path lookup only for a session without one.

Tests: a session on an `--ssh` host whose checkout no longer exists counts toward the repository it started in.
