# [M] Report how long and why a PR is idle, and advance the longest-idle first

## Goal

`quest pr list --json` and `quest status` report when work last happened on each open PR and what it waits on, and `/quest-run` dispatches the longest-idle PR it can advance first.

Non-goals: an idle threshold, a dashboard view, or changing who may take over a hold ([dead-hold-takeover.md](/quest/m0/idle-prs/dead-hold-takeover.md)).

## Plan

Decided 2026-12-21 (maintainer, `/quest-plan` after a repository and transcript audit): ✅ report the reason and act on it (rejected: report only; drop).

Evidence from ClickHouse `ui_pr_lifecycle`, PRs merged 2026-12-07 to 12-21 in every repository: PRs open over 24 hours were 11% of merged PRs outside this repository and 72% of their open hours (6% and 59% here). Their longest stretch without a session fell between review rounds on 284 of 456 PRs and before the first review on 141. Nothing records why, so the reason is part of this quest.

- Add `idleSince`: the latest push, hold change, `quest review` status, or comment by an account with write access. Do not use GitHub's `updatedAt`, which bot comments move.
- Add `idleReason`, the first that applies: `held` (`quest:active` or a starter hold), `queued`, `maintainer` or `outside` (`## Waiting`), `locked` (review checkpoint), `outage` (a reviewer outage recorded in `## Waiting`), `checks` (required checks running), else `actionable`. Reuse the classification `quest status` and `quest waiting` already make rather than parsing the body again.
- Report the duration without a cutoff, since no measured value separates slow from abandoned.
- `assets/skills/run.md`: each round, dispatch `actionable` PRs in ascending `idleSince` before starting quests. Replace the existing ordering prose instead of adding a second rule.
- Read everything in the GraphQL query `quest pr list` already sends, so the change adds no request.
- Verification: a table test covering each reason and a PR matching several, plus `quest pr list --json` run against a live repository.

## Related

- [Take over holds whose session ended](/quest/m0/idle-prs/dead-hold-takeover.md) - splits `held` into live and dead
