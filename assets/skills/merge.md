---
description: Use when a reviewed PR is picked to land, to check readiness and queue it. Not for fixing PRs or waiting on checks.
guide: Deletion, Contributors, Summaries, Questions
---

Requires write access to the PR's base repository; stop and report if you lack it (non-maintainers cannot queue or merge upstream PRs). Run inline in the picking session (never a subagent). Never fix, push, or wait on GitHub; hand work back to `/quest-iterate`. Release any hold you hold on the PR first (`quest release <pr> <token>`).

1. **Inspect** the PR (argument or current branch) with `quest status <pr>`. Stop if another session holds it.
2. **Check landability**:
   - Not a draft, no conflicts, not `changes_requested`, no failed checks (required or not), and required checks passed (except `quest land`, which runs in the queue).
   - No open local/human findings, no open decisions, no `signal` lines (and no `thread` lines if the base requires conversation resolution).
   - **Counting review**: `quest status` shows a maintainer `review-record` that is `current` or `diff-identical` with `local-review` (never `no-local-review` or an online reviewer alone). On GitHub, also verify the reviewed head's `quest review` commit status (`gh api repos/<owner>/<repo>/commits/<sha>/status --jq '.statuses[] | select(.context == "quest review") | [.state, .description]'`) is `success`, matches the shown tier, and matches the base's `RISK.md` blob (`git fetch <remote> <base>` then `git rev-parse --short=12 FETCH_HEAD:RISK.md`, or `none`).
   - Changes since the reviewed head skip re-review only for: conflict-free or merge-driver-resolved base merges, a reviewer's suggested patch applied verbatim, or a bot land-fixer mechanical fix. A tier rise ends the pick (tell the user).
3. **Route**:
   - Required checks still pending -> report the pick stands; don't wait.
   - Standing `changes_requested` after all findings/threads are settled -> ask the user.
   - Anything else needed -> run `/quest-iterate` (inline here, or return to the coordinator under `/quest-run`), then re-run `/quest-merge`.
4. **Queue**: run an installed `quest` outside the PR's checkout: `quest merge <pr> --land <40-char head SHA>` (add `--squash`/`--rebase` per repo rules; never pass `--direct` unless explicitly asked). Follow refusals (sending fixes/merges to `/quest-iterate`; ask if refused unchanged or stuck). Relay the printed outcome and SHA without waiting. Never close a PR to unstick it.

When asking the user for a pick, use the guide's Questions pick prompt (quoting every `Agent:` entry of the PR's `## Decisions`).
