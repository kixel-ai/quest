---
description: Use when a reviewed PR is picked to land, to check readiness and queue it. Not for fixing PRs or waiting on checks.
guide: PR hygiene, Deletion, Contributors, Questions, Summaries
---

Requires base write access. Run inline, never in a subagent. Release your hold first. Leave fixes, pushes and waits to `/quest-iterate`.

1. **Check** `quest next <pr> --json` in the base repository.
   - For `merge_candidate`, settle each `judge`, asking what the pick leaves open.
   - For `ask_human`, require a pick covering every reason. Stop on a review lock, failed security pass or open `## Waiting` or `AFK (unsure)` item.
   - For `wait`, proceed only on `checks_pending` or `checks_unreported`.
   - Otherwise run `/quest-review`, `/quest-iterate` or `decide`, then return.
2. **Queue** via installed `quest pr land <pr> <40-char head SHA>` outside the checkout (`--squash` or `--rebase` per repo). Automatic gates apply by default. Add `--pick` only for the user's explicit pick, `--direct` only if requested. Prefix either with `QUEST_USER_ASKED=1`. Follow refusals. Report outcome and SHA without waiting. Never close a stuck PR to unblock it.

Ask for a pick with Questions' pick prompt.
