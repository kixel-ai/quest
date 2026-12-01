---
description: Use only when the user asks for a fresh approach to a stuck branch, such as review rounds that keep finding issues or fixes that do not converge; no skill or agent runs it on its own. Not for routine work or broken environments.
guide: Questions
---

Run `quest advise "<what was tried, what failed, and what keeps recurring>"` from a checkout of the branch's committed head, the PR's head when it has one (detached if another worktree holds the branch), passing the PR's `--base <remote>/<base>` and, when detached, `--branch <head-branch>` (see `quest advise --help` for those and `--limit`). It asks the first model of the PR's review level that can run, as often as the user asks. Exit 3 (no advisor available) is an outage: report it.

Summarize each approach with your take and the recommendation, then stop whatever its verdict: no edits, nothing posted to GitHub. Run from a pick prompt or review stop, return the advice there, which asks its own choices again. Standalone, ask the user to pick, with your recommendation: fix the findings as their reviewer recommends, take the advisor's approach, accept the findings, or drop the PR. A fix or approach pick goes to `/quest-iterate` as fix instructions (an approach with a `Design change:` comment). An accept pick runs `quest review --accept <reason>` with the same `--base` and `--branch` (without upstream write access, hand it off via `/quest-review`). Only the user closes the PR on a drop. An agent that cannot prompt returns the choices in its report and leaves any `## Waiting` entry to the calling workflow.
