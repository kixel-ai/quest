---
description: Use when a reviewed PR is picked to land, to check readiness and queue it. Not for fixing PRs or waiting on checks.
guide: PR hygiene, Deletion, Contributors, Summaries, Questions
---

Requires write access to the PR's base repository; stop if lacking it. Run inline (never a subagent). Never fix, push, or wait on GitHub; hand work to `/quest-iterate`. Release any hold you hold first (`quest release <pr> <token>`).

1. **Inspect**: find the PR (arg or current branch) in `quest next --json`, run from its base repository.
2. **Check landability** by its `action`:
   - `merge_candidate`: settle each `judge` question, asking the user about any their pick does not cover.
   - `ask_human`: go on only if the user's pick answers every one of its `reasons`, never for a lock, a failed security pass, or an open `## Waiting` or `AFK (unsure)` item.
   - `wait`: on `checks_pending` or `checks_unreported` the pick stands; don't wait. Otherwise stop, such as when another session holds it.
   - Else -> `/quest-review` or `/quest-iterate` as named (inline, or return to `/quest-run`), then re-run `/quest-merge`.
3. **Trivial post-review edits** (`trivial_edits`): skip re-review only when commits since the reviewed head are non-behavioral or mechanical (e.g. clean base merges, formatting, typos, docs/comments, verbatim suggestions, `quest check --fix`, or base-merge lockfile/snapshot refreshes without new dependency versions). Any change to logic, control flow, dependencies, API, state, concurrency, security, or behavioral tests still runs `/quest-review`.
4. **Queue**: run installed `quest` outside the PR checkout: `quest merge <pr> --land <40-char head SHA>` (`--squash`/`--rebase` per repo rules; `--direct` only if asked). Add `--auto` only for coordinator auto-merge picks, including their requeues. Omit it for a user pick, even when GitHub enables auto-merge. Follow refusals (`/quest-iterate` for fixes/merges; ask if unchanged/stuck). Report outcome and SHA without waiting; never close a PR to unstick it.

Use Questions' pick prompt when asking for a pick.
