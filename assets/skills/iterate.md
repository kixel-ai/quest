---
description: Use when updating an open PR to settle decisions, fix CI, resolve conflicts, or address review findings. Not for starting a new quest or queueing a ready PR to land.
guide: Format, Creation, Execution, Summaries
skills: grill
---

Own the PR (argument, plus any extra text as user feedback) until it is landable.

1. **Take hold**: run `quest iterate <pr> [token]` (passing any briefed/existing token and keeping the printed one). Stop and report if refused or you cannot push. Use a detached checkout if another worktree holds the branch. Tag your `Implementer:` line with any briefed size, arm, cohort, and advisor (e.g. `(iterate, XS, arm B, cohort ..., advisor ...)`).
2. **Assess**: run `quest status <pr>` and read the PR, quest, reviews, and surrounding code. Judge the overall approach before editing. On a review `next decide` stop, a `checkpoint` line in `quest status`, or fixes that stop converging, run `/quest-advise` once.
3. **Decide & fix**: settle PR decisions (`## Waiting`, feedback, findings) via the grill interview and record them in PR `## Decisions` (leave follow-up decisions to the merge pick round, recording any answers already given). Fix conflicts, failing checks, real review findings (decline the rest where posted, one line each), and any `signal` lines `quest status` prints. Disable GitHub auto-merge (`gh pr merge <pr> --disable-auto`) before pushing if enabled.
4. **Finish**: once complete with no non-followup user decisions open, run `/quest-review` passing your token. If stopping early on an already-ready PR, push, review with `quest review --base <remote>/<base>` (`--branch <head-branch>` if detached), and update the summary. Always release your hold (`quest release <pr> <token>`) whenever stopping, including to ask. Never merge.
