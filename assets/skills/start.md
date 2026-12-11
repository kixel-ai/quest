---
description: Use to claim and implement one ready quest in its own PR. Not for planning quests or iterating on a claimed PR.
guide: Model, Format, Creation, Execution, Pull requests, Summaries, Questions
---

Implement the named quest in its PR:

1. Claim it with `quest start <quest>` (stop and report if refused). Pass `--cleared` only when you were told, or verified, that every `## Waiting` item on the quest and its epics is an outside wait that has cleared, and delete those items in the PR. If it prints a worktree directory after the PR URL, do all work there. Release with `quest start --release <quest>` if you must stop before pushing work. When starting standalone (not dispatched with pre-start advice already settled) and `quest unblocked --json` (or `quest waiting --json` under `--cleared`) marks the quest `advise: true`, run `quest advise --quest <path>` before editing (on any nonzero exit, proceed and note it): apply non-scope refinements directly and record each as an `Agent:` entry in PR `## Decisions`, and pause to ask (or list under `## Waiting` if unable to prompt) on `challenge_settled_decision`, `scope_cut`, any change contradicting the quest's Goal/Plan, a major redesign/split, or `drop`.
2. Implement until complete or blocked, batching known file reads and searches into parallel tool calls, then push and update the PR description. You are blocked once the same check or approach fails twice with no new understanding of why: stop varying it and hand it back as an open decision with what you tried, recommending `/quest-advice` when no fix converges.
3. If complete with no open decisions, run `/quest-review`. Otherwise ask open decisions for this PR (recording answers in PR `## Decisions`) before running `/quest-review`; if unable to prompt, or if work remains unfinished or blocked on an outside condition, keep the PR a draft and list only this PR's open decisions (`Maintainer:` choice list), remaining work, or external blockers under `## Waiting`.
