---
description: Use when a reviewed PR is picked to land, to check readiness and queue it. Not for fixing PRs or waiting on checks.
guide: Deletion, Contributors, Summaries, Questions
---

Requires write access to the PR's base repository; stop if lacking it. Run inline (never a subagent). Never fix, push, or wait on GitHub; hand work to `/quest-iterate`. Release any hold you hold first (`quest release <pr> <token>`).

1. **Inspect** the PR (arg or current branch) with `quest status <pr>`. Stop if another session holds it.
2. **Check landability**:
   - Not draft, no conflicts, not `changes_requested`, no failed checks, required checks passed (except `quest land`, which runs in the queue).
   - No open local/human findings, open decisions, or `signal` lines (nor `thread` lines if conversation resolution is required).
   - **Counting review**: maintainer `review-record` is `current` or `diff-identical` with `local-review` (or on `low`/`medium`, `stale` only by trivial edits below). On GitHub, verify the reviewed head's `quest review` status (`gh api repos/<owner>/<repo>/commits/<sha>/status --jq '.statuses[] | select(.context == "quest review") | [.state, .description]'`) is `success`, matching tier and base `RISK.md` (`git fetch <remote> <base>`, `git rev-parse --short=12 FETCH_HEAD:RISK.md`, or `none`).
   - **Trivial post-review edits**: skip re-review on a `low` or `medium` writer PR when commits since a passing `local-review` are only trivial (clean/mechanical base merges, formatting, typos, comments/docs, verbatim reviewer suggestions, `quest check --fix`, base-merge lockfile/snapshot refreshes without new dependency versions, or mechanical lint/import fixes that don't alter control flow or behavior) with no tier rise, and queue directly. `high` PRs (which the land gate enforces) and any change to logic, control flow, dependencies, an API, state, concurrency, security, or a behavioral test still run `/quest-review`. A tier rise ends the pick (tell user).
3. **Route**:
   - Pending required checks -> pick stands; don't wait.
   - Standing `changes_requested` with all findings/threads settled -> ask user.
   - Else -> `/quest-iterate` (inline, or return to `/quest-run`), then re-run `/quest-merge`.
4. **Queue**: run installed `quest` outside the PR checkout: `quest merge <pr> --land <40-char head SHA>` (`--squash`/`--rebase` per repo rules; `--direct` only if asked). Follow refusals (`/quest-iterate` for fixes/merges; ask if unchanged/stuck). Report outcome and SHA without waiting; never close a PR to unstick it.

Use Questions' pick prompt when asking for a pick.
