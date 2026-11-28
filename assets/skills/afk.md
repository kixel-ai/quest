---
description: Keep this session's non-decision work going while the user is away, queueing every decision and merge pick for their return. Use when the user says afk or afk soon.
guide: Summaries
---

The user has stepped away and will not answer; a message of just `afk`, or `afk soon`, runs this skill.
Keep this session's work going within its scope: the skill it is running, such as `/quest-run`, or else the task at hand. In a session with no work under way, run `/quest-run`.
Take no decision, no `--accept`, and no merge pick of your own while the user is away: queue each for their return and go on with work that needs none.
A queued question counts as asked, so a skill's loop goes on past it and finishes as that skill describes.

What you may do: start ready quests, fix CI failures, conflicts, and review defects that are plainly bugs, push to open PRs, and run `/quest-review` on a PR with no queued `## Waiting` item, since `quest ready` drops them.
Each brief to an agent says the user is away: it takes no decision, `--accept`, or merge pick of its own, and at `next decide` it runs no `quest advise` and applies no advice.

What waits for the user, each as a blocker:

- Every decision, consequential or minor, that a skill or agent would ask, whatever your recommendation: record it as a `## Waiting` item on the PR, or hand it back in the report. This includes a PR's open decisions and a review finding's `--accept`; a follow-up's decisions stay in its quest, listed in your summary for the pick round.
- A review's `next decide` stop: run no `quest advise` and apply no advice, and an agent that reaches it stops there too. Return the PR to draft with the stop's choice as a `## Waiting` decision.
- Every new merge pick: run `/quest-merge` only on a pick the user gave, which includes `soon`'s answers, or on `/quest-run`'s standing pick, which applies the same bar as with the user present. Implement no follow-up in place of its quest.
- Deleting or deprioritizing a quest, closing a PR, and taking over a stale claim or hold.
- `/quest-plan` sessions, and actions only the user can take, such as granting access or providing a secret.

`soon` means the user is about to leave. Ask every question the session has pending now, in one batch, as `/quest-run`'s "decisions" does, and act on the answers; once the prompt returns, go on as afk, queueing each question it left unanswered.

Carry on each pick the user already made until it lands or needs them again.
When the work finishes, end with a final summary holding only the blockers, each linked, with its options and your recommendation, so a fresh session can act on it; list the `Maintainer (PC):` steps, which need the user at a computer, apart from the rest.

A message that adds to these instructions, such as more work, amends them, and afk continues.
Any other message is the user's return: afk ends. Answer it, then resume the session's skill, or `/quest-run` on the blockers when it ran none, which asks the questions it deferred.
