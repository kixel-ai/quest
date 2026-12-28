---
description: Use when a reviewed PR is picked to land, to check readiness and queue it. Not for fixing PRs or waiting on checks.
guide: PR hygiene, Deletion, Contributors, Questions, Summaries
---

Requires write access to the PR's base repository. Run inline, never in a subagent, and never fix, push, or wait on GitHub: hand that work to `/quest-iterate`. Release any hold you have first.

1. **Check** the PR's action in `quest next <pr> --json`, run from its base repository:
   - `merge_candidate`: settle each `judge` question, asking about any the user's pick does not cover.
   - `ask_human`: go on only if the pick answers every reason, never for a review lock, a failed security pass, or an open `## Waiting` or `AFK (unsure)` item.
   - `wait`: go on for `checks_pending` or `checks_unreported`; otherwise stop.
   - Anything else goes to `/quest-review`, `/quest-iterate`, or `decide`, then back here.
2. **Queue** with an installed `quest` outside the PR checkout: `quest pr land <pr> <40-char head SHA>` (`--squash` or `--rebase` per the repository's rules), prefixed with `QUEST_USER_ASKED=1` only for the user's own pick, which it records, and with `--auto` for coordinator picks and their requeues. Add `--direct` only if asked. Follow refusals, report the outcome and SHA without waiting, and never close a PR to unstick it.

Ask for a pick with Questions' pick prompt.
