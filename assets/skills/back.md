---
description: Use when returning from /quest-afk to review and relitigate uncertain AFK decisions, held PRs, and queued blockers, then resume normal interactive mode. Not for starting unattended work.
guide: Coordination, Merge picks, Contributors, Summaries, Questions
skills: grill, merge
---

The user is back. End `/quest-afk` across all hosts and return to normal interactive prompting; let running workers finish, telling each that the user is back (new choices go to the coordinator) and briefing any an overturned decision affects.

1. **Gather**: collect everything that needs review (even after compaction or in a fresh session):
   - Open PRs with unresolved `AFK (unsure):` decisions (`afkUnsure` in `quest pr list --json`, `afk-unsure` in `quest status`), including review locks AFK resolved, and every other ready, unqueued PR AFK left for a merge pick (`Ask first` exclusions, or all when AFK took no merge picks).
   - PRs merged since the AFK run started (`gh pr list --state merged --search 'AFK in:body merged:>=<start>' --limit 1000`; in a fresh session without the start time, `--search 'AFK in:body sort:updated-desc' --limit 100`): list those with confident `AFK:` decisions briefly by full URL so the user can spot-check and call out any to revisit (no prompt per decision). Merge picks keep `AFK (unsure)` PRs unmerged.
   - Open hard blockers (`quest waiting --json`, review `next decide` / `--accept` lockouts, untrusted/release PR picks, queued PR closes and untracked PRs' close-vs-keep picks, queued `/quest-import` issue closes and external replies, `Maintainer (action):` / `Maintainer (PC):` waits).
2. **Settle uncertain decisions**: prompt each `AFK (unsure)` item the same way `/quest-run` would have prompted it (using the grill skill and Questions rules, batching independent items into multi-question dialogs): ask the underlying decision directly with the PR/quest URL and self-contained context, offering each concrete course of action as its own option with the recommended one marked `(Recommended)` (never a generic keep/revert label), plus `/quest-advice` and `"Explain it first"`.
   - **Confirmed on a held PR**: update PR `## Decisions` to replace each confirmed `AFK (unsure):` line with `Maintainer:` (so `/quest-merge` and `/quest-run` see it settled); once all are confirmed, queue it with `/quest-merge` (asking Questions' pick prompt first if it still requires a separate merge pick).
   - **Overturned on an open PR**: post a `Maintainer decision:` PR comment, update PR `## Decisions` to replace the `AFK (unsure):` entry, and dispatch `/quest-iterate` (passing `QUEST_USER_ASKED=1` when unlocking a review checkpoint or `--accept`).
   - **Overturned on a merged PR or quest**: open a follow-up or revert PR (or `quest-run/<slug>` PR for quest `## Plan` changes) implementing the user's pick.
3. **Settle hard blockers and picks**: ask the pick prompt for held ready PRs, then remaining review lockouts, untrusted/release PR picks, queued closes and `/quest-import` issue actions, and `Maintainer (action):` / `Maintainer (PC):` waits in priority order.
4. **Resume**: continue `/quest-run`, `/quest-yolo`, or `/quest-import` interactively once relitigation and blockers are settled or dispatched, or end with a `## Summaries` report if the user only wanted to settle AFK decisions.
