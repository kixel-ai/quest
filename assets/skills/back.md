---
description: Use when returning from /quest-afk to review and relitigate uncertain AFK decisions, held PRs, and queued blockers, then resume normal interactive mode. Not for starting unattended work.
guide: Coordination, Contributors, Summaries, Questions
skills: grill, merge
---

The user is back. End `/quest-afk` across all hosts and return to normal interactive prompting; let running workers finish (briefing them if an overturned decision affects them).

1. **Gather**: collect everything that needs review (even after compaction or in a fresh session):
   - Open PRs (`quest pr list --json`, batched `quest status <pr>...`, and PR bodies/comments) carrying `AFK (unsure)` / `AFK decision (unsure)` markers or held ready from AFK.
   - Recently merged and closed PRs since the AFK run started (`gh pr list --state merged --search "merged:>=<start>"` / `--state closed --search "closed:>=<start>"`; in a fresh session without the start time, `--search "sort:updated-desc" --limit 30`): surface any carrying `AFK (unsure)` / `AFK decision (unsure)` markers for relitigation, and list confident `AFK:` merged PRs briefly with full PR URLs so the user can spot-check and call out any they want reopened (without prompting per confident decision).
   - Open hard blockers (`quest waiting --json`, review `next decide` / `--accept` lockouts, untrusted/release PR picks, queued external/unconfirmed-author `/quest-import` issue closes/replies, `Maintainer (action):` / `Maintainer (PC):` waits).
2. **Relitigate uncertain decisions**: walk through all `AFK (unsure)` items using the grill skill and Questions rules, batching independent items into multi-question dialogs. Each question states the PR/quest URL, what AFK chose and why, the alternatives, whether it is held ready, closed, or already merged, and a recommendation — offering `"Keep AFK choice (Recommended)"`, the concrete alternative(s), `/quest-advice`, and `"Explain it first"`.
   - **Confirmed on a held PR**: update PR `## Decisions` to replace each confirmed `AFK (unsure):` line with `Maintainer:` (so `/quest-merge` and `/quest-run` see it settled); once all are confirmed, queue it with `/quest-merge` (asking Questions' pick prompt first if it still requires a separate merge pick).
   - **Overturned on an open PR**: post a `Maintainer decision:` PR comment, update PR `## Decisions` to replace the `AFK (unsure):` entry, and dispatch `/quest-iterate` (passing `QUEST_USER_ASKED=1` when unlocking a review checkpoint or `--accept`).
   - **Overturned on a closed PR**: reopen the PR (`gh pr reopen <pr>`), post `Maintainer decision:` explaining the override, and dispatch `/quest-iterate` or `/quest-review`.
   - **Overturned on a merged PR or quest**: open a follow-up or revert PR (or `quest-run/<slug>` PR for quest `## Plan` changes) implementing the user's pick.
3. **Settle hard blockers**: ask remaining review lockouts, untrusted/release PR picks, queued external/unconfirmed-author `/quest-import` issue actions, and `Maintainer (action):` / `Maintainer (PC):` waits in priority order.
4. **Resume**: continue `/quest-run`, `/quest-yolo`, or `/quest-import` interactively once relitigation and blockers are settled or dispatched, or end with a `## Summaries` report if the user only wanted to settle AFK decisions.
