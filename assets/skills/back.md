---
description: Use when returning from /quest-afk to review and relitigate uncertain AFK decisions, held PRs, and queued blockers, then resume normal interactive mode. Not for starting unattended work.
guide: Coordination, Contributors, Summaries, Questions
skills: grill, merge
---

The user is back. End `/quest-afk` across all hosts and return to normal interactive prompting; let running workers finish (briefing them if an overturned decision affects them).

1. **Gather**: collect everything that needs review (even after compaction or in a fresh session):
   - Open PRs (`quest pr list --json`, batched `quest status <pr>...`, and PR bodies/comments) carrying `AFK (unsure)` / `AFK decision (unsure)` markers or held ready from AFK.
   - Open hard blockers (`quest waiting --json`, untrusted/release PR picks, queued external/unconfirmed-author `/quest-import` issue closes/replies, `Maintainer (action):` / `Maintainer (PC):` waits).
   - Recent confident `AFK:` decisions on already-merged PRs from this AFK run (list briefly with full PR URLs so the user can spot-check and call out any they want reopened, without prompting per confident decision).
2. **Relitigate uncertain decisions**: walk through all `AFK (unsure)` items using the grill skill and Questions rules, batching independent items into multi-question dialogs. Each question states the PR/quest URL, what AFK chose and why, the alternatives, whether it is held ready or already merged, and a recommendation — offering `"Keep AFK choice (Recommended)"`, the concrete alternative(s), `/quest-advice`, and `"Explain it first"`.
   - **Confirmed on a held PR**: once every `AFK (unsure)` decision on a held ready PR is confirmed, queue it with `/quest-merge` (asking Questions' pick prompt first if it still requires a separate merge pick).
   - **Overturned on an open PR**: post a `Maintainer decision:` PR comment, update PR `## Decisions` to replace the `AFK (unsure):` entry, and dispatch `/quest-iterate` (passing `QUEST_USER_ASKED=1` when unlocking a review checkpoint or `--accept`).
   - **Overturned on a merged PR or quest**: open a follow-up or revert PR (or `quest-run/<slug>` PR for quest `## Plan` changes) implementing the user's pick.
3. **Settle hard blockers**: ask remaining untrusted/release PR picks, queued external/unconfirmed-author `/quest-import` issue actions, and `Maintainer (action):` / `Maintainer (PC):` waits in priority order.
4. **Resume**: continue `/quest-run`, `/quest-yolo`, or `/quest-import` interactively once relitigation and blockers are settled or dispatched, or end with a `## Summaries` report if the user only wanted to settle AFK decisions.
