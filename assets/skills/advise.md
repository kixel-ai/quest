---
description: Ask a stronger model, only when the user asks, for a fresh approach to a stuck branch; no skill or agent runs it on its own.
guide: Questions
---

The user runs this, or picks it at a stalled PR, a review dispute, or a merge pick, since they weigh a fresh approach that may redesign what the quest settled.
No skill, agent, or afk session runs it on its own.

Work in a checkout of the branch's committed head, the PR's head when it has one, detached when another worktree holds the branch, as `/quest-review` does, since the advisor reads the checkout's `HEAD` as the change.
Run `quest advise "<what was tried and where it is stuck>"` from it, passing `--base` and `--branch` as you would to `quest review`.
Say concretely what was tried, what failed, and which findings or errors keep coming back; the advisor already reads the change, its quest, the PR body, and the saved review rounds.
Use it for a stuck branch, not for routine work or for an environment failure, such as a missing tool or a network error, which advice cannot fix.
It asks the first model of the PR's review level that can run, as often as the user asks, and prints the level, the models it passed over, and the advice.
When it exits 3 because no advisor could run, report the outage.

When the request you work on states an explicit limit, such as "fix the packaging only", pass it with `--limit`.

Report the advice, a line per approach with your take and the recommendation, then stop: make no edit and write nothing to GitHub, whatever its verdict says.
Ask the user for the pick, with your recommendation: fix the findings as their reviewer recommends, take the advisor's recommended approach, accept the findings, or drop the PR.
They pick by giving fix instructions, which `/quest-iterate` then follows, so a redesign past the quest's settled scope is the user's.
An agent that cannot prompt returns the choices in its report, and leaves any `## Waiting` entry to the workflow that called it, since this skill alone writes nothing to GitHub.
