---
description: Use when a reviewed PR is picked to land, to check readiness and queue it. Not for fixing PRs or waiting on checks.
guide: PR hygiene, Deletion, Contributors, Summaries, Questions
---

Requires write access to the PR's base repository; stop if lacking it. Run inline (never a subagent). Never fix, push, or wait on GitHub; hand work to `/quest-iterate`. Release any hold you hold first (`quest release <pr> <token>`).

1. **Inspect** the PR (arg or current branch) with `quest status <pr>`. Stop if another session holds it.
2. **Check landability**:
   - Not draft, no conflicts, not `changes_requested`, no failed checks, required checks passed (except `quest land` and `expected` requirements verified to run only on queue candidates).
   - No open local/human findings, open decisions (including unresolved `AFK (unsure)` entries in `## Decisions`), or `signal` lines (nor `thread` lines if conversation resolution is required).
   - **Counting review**: maintainer `review-record` is `current` or `diff-identical` with `local-review` (or `stale` only by trivial edits below). On GitHub, verify the reviewed head's `quest review` status (`gh api repos/<owner>/<repo>/commits/<sha>/status --jq '.statuses[] | select(.context == "quest review") | [.state, .description]'`) is `success`.
   - **Trivial post-review edits**: skip re-review on a writer PR when commits since a passing `local-review` are only non-behavioral or mechanical (e.g. clean base merges, formatting, typos, docs/comments, verbatim suggestions, `quest check --fix`, or base-merge lockfile/snapshot refreshes without new dependency versions) and queue directly; a PR changing `.github/workflows/` or `.github/actions/` (enforced by the land gate) and any change to logic, control flow, dependencies, API, state, concurrency, security, or behavioral tests still run `/quest-review`.
3. **Route**:
   - Pending or unreported required PR checks -> pick stands; don't wait.
   - Standing `changes_requested` with all findings/threads settled -> ask user.
   - Else -> `/quest-iterate` (inline, or return to `/quest-run`), then re-run `/quest-merge`.
4. **Queue**: run installed `quest` outside the PR checkout: `quest merge <pr> --land <40-char head SHA>` (`--squash`/`--rebase` per repo rules; `--direct` only if asked). Add `--auto` only for coordinator auto-merge picks, including their requeues. Omit it for a user pick, even when GitHub enables auto-merge. Follow refusals (`/quest-iterate` for fixes/merges; ask if unchanged/stuck). Report outcome and SHA without waiting; never close a PR to unstick it.

Use Questions' pick prompt when asking for a pick.
