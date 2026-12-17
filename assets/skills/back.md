---
description: Use when returning from /quest-afk to review and relitigate uncertain AFK decisions, held PRs, and queued blockers, then resume normal interactive mode. Not for starting unattended work.
guide: Coordination, Merge picks, Contributors, Summaries, Questions
skills: grill, merge
---

The user is back. End `/quest-afk` across all hosts and return to normal interactive prompting; let running workers finish, telling each that the user is back (new choices go to the coordinator) and briefing any an overturned decision affects.

1. **Gather**: collect everything that needs review (even after compaction or in a fresh session):
   - Open PRs with unresolved `AFK (unsure):` decisions (`afkUnsure` in `quest pr list --json`, `afk-unsure` in `quest status`), including review locks AFK resolved, and every other ready, unqueued PR AFK left for a merge pick (`Ask first` exclusions, or all when AFK took no merge picks).
   - PRs merged since the AFK run started (`gh pr list --state merged --search 'AFK in:body merged:>=<start>' --limit 1000`; in a fresh session without the start time, `--search 'AFK in:body sort:updated-desc' --limit 100`): list those with confident `AFK:` decisions briefly by full URL so the user can spot-check and call out any to revisit (no prompt per decision). Merge picks keep `AFK (unsure)` PRs unmerged.
   - Open hard blockers (`quest waiting --json`, review `next decide` lockouts — advisor `drop`, disputed `Security pass:`, Round 5+ circuit breaker, or `--accept` — untrusted/release PR picks, queued PR closes and untracked PRs' triage picks, queued `/quest-import` issue closes and external replies, `Maintainer (action):` / `Maintainer (PC):` waits).
2. **Settle uncertain decisions**: ask each `AFK (unsure)` decision like a normal `/quest-run` decision, batching independent ones per grill and Questions — give the PR/quest URL and brief decision context, with no AFK framing, review summary, or `"Confirm ...?"` prompt. Put the implemented choice first as a concrete option (never `"Keep AFK choice"`), then the alternatives, `/quest-advice`, and `"Explain it first"`, ending the recommended option with `(Recommended)`.
   - **Kept on a held PR**: update PR `## Decisions` to replace each kept `AFK (unsure):` line with `Maintainer:` (so `/quest-merge` and `/quest-run` see it settled); once all are settled, queue it with `/quest-merge` (asking Questions' pick prompt first if it still requires a separate merge pick).
   - **Changed on an open PR**: post a `Maintainer decision:` PR comment, update PR `## Decisions` to replace the `AFK (unsure):` entry, and dispatch `/quest-iterate` (passing `QUEST_USER_ASKED=1` when unlocking a review checkpoint or `--accept`).
   - **Changed on a merged PR or quest**: open a follow-up or revert PR (or `quest-run/<slug>` PR for quest `## Plan` changes) implementing the user's pick.
3. **Settle hard blockers and picks**: ask the pick prompt for held ready PRs, then remaining review lockouts, untrusted/release PR picks, queued closes and `/quest-import` issue actions, and `Maintainer (action):` / `Maintainer (PC):` waits in priority order.
4. **Resume**: continue `/quest-run`, `/quest-yolo`, or `/quest-import` interactively once decisions and blockers are settled or dispatched; if the user only wanted to settle AFK decisions, wait on PRs this pass queued via `quest wait --land <pr...>` and handle any `landing-stopped` handbacks per Merge picks before ending with a `## Summaries` report.
