---
description: Use when updating an open PR to settle decisions, fix CI, resolve conflicts, or address review findings. Not for starting a new quest or queueing a ready PR to land.
guide: Format, Creation, Execution, Contributors, Summaries
skills: grill
---

Own the PR (argument, plus any extra text as user feedback) until it is landable.

1. **Take hold**: run `quest iterate <pr> [token]` (passing any briefed/existing token and keeping the printed one). Stop and report if refused, if you cannot push to a non-takeover PR, or on a contributor PR without a takeover pick (on takeover, clear the head per Contributors before running or changing anything). Use a detached checkout if another worktree holds the branch. Tag your `Implementer:` line with any briefed size and, while its cohort is running, arm and cohort (e.g. `(iterate, XS, arm B, cohort ...)`).
2. **Assess**: run `quest status <pr>` and read the PR, quest, reviews, and surrounding code, batching known file reads and searches into parallel tool calls. Judge the overall approach before editing. At a review `next decide` stop or a `checkpoint` line in `quest status`, change no approach and run no `quest advise`: hand the PR back for the user's pick, which may be `/quest-advice`, or under `## Waiting` if unable to prompt. Once your brief carries their answer, such as fix instructions, follow it; a merge pick alone is no answer.
3. **Decide & fix**: settle PR decisions (`## Waiting`, feedback, findings) via the grill interview and record them in PR `## Decisions`. Fix conflicts, failing checks, and real review findings (decline the rest where posted, one line each), and answer any remaining `signal` lines `quest status` prints (reply in the finding's thread, link its review in a comment, or link the decision in a comment saying how the head applies it). Disable GitHub auto-merge (`gh pr merge <pr> --disable-auto`) before pushing if enabled.
4. **Finish**: once complete with no user decisions open, run `/quest-review` passing any hold token you have. If stopping early on an already-ready PR, push, review with `quest review --base <remote>/<base>` (`--branch <head-branch>` if detached), following each round's `next` line and pushing each fix before the next round, and update the summary. Release any hold token (`quest release <pr> <token>`) whenever stopping, including to ask. Never merge.
