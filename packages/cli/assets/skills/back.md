---
description: Use when returning from /quest-afk to review and relitigate uncertain AFK decisions, held PRs, and queued blockers, then resume normal interactive mode. Not for starting unattended work.
guide: Coordination, Merge picks, Contributors, Questions, Summaries
skills: grill, merge
---

The user is back. End `/quest-afk` on every host and return to interactive prompting: let running workers finish, telling each that new choices come back to you.

1. **Gather**: run `quest next --back --json` (with `--since <UTC start>` when known) for `afkUnsure`, `heldReady`, `blockers`, and `mergedAfk`. List `mergedAfk` briefly by full URL for spot checks, without a prompt per decision. Add queued closes, external replies, and queued external or unconfirmed-author `Plan` and `Fix` recommendations from `/quest-import`.
2. **Ask with the harness's question tool** (never prose questions; batch independent choices per Questions), starting with each `AFK (unsure)` decision as an ordinary question (no AFK framing or `"Confirm?"`), with the implemented choice first as a concrete option:
   - Kept: `QUEST_USER_ASKED=1 quest pr decide <pr> --settle-afk --index <n>` without `--comment`, which would hold the head. List without writing via `quest pr decide <pr> --settle-afk`. Once all are settled, queue it with `/quest-merge`, asking the pick prompt if it still needs a pick.
   - Changed on an open PR: the same with `--text <pick> --comment`, then dispatch `/quest-iterate` (a picked acceptance runs `QUEST_USER_ASKED=1 quest review accept --reason <text> --user-asked`). Changed after merging: open a follow-up or revert PR.
3. **Include the rest in that prompt** (or a follow-up question-tool batch): held ready PRs, review locks and flagged decisions, untrusted and release picks, queued closes, queued external or unconfirmed-author `Plan` and `Fix` recommendations, then `Maintainer (action):` and `Maintainer (PC):` waits.
4. **Resume** the loop, or if there is none, wait on the PRs this pass queued with `quest wait land <pr...>` before summarizing.
