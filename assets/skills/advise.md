---
description: Use only when the user asks for a fresh approach to a stuck branch, such as review rounds that keep finding issues or fixes that do not converge; no skill or agent runs it on its own. Not for routine work or broken environments.
guide: Questions
---

Run `quest advise "<what was tried, what failed, and what keeps recurring>"` from a checkout of the branch's committed head, the PR's head when it has one (detached if another worktree holds the branch; see `quest advise --help` for `--base`, `--branch`, `--limit`). It asks the first model of the PR's review level that can run, as often as the user asks. Exit 3 (no advisor available) is an outage: report it.

Summarize each approach with your take and the recommendation, then stop whatever its verdict: no edits, nothing posted to GitHub. Ask the user to pick, with your recommendation: fix the findings as their reviewer recommends, take the advisor's approach, accept the findings, or drop the PR. They pick by giving fix instructions, which `/quest-iterate` follows. An agent that cannot prompt returns the choices in its report and leaves any `## Waiting` entry to the calling workflow.
