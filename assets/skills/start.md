---
description: Use to claim and implement one ready quest in its own PR. Not for planning quests or iterating on a claimed PR.
guide: Model, Format, Creation, Execution, PR hygiene, Summaries, Questions
---

Implement the named quest in its PR:

1. When given a routing command, run it verbatim before claiming, including any `--plan-advice` draw even if advice failed. Claim it with `quest start <quest>` (stop and report if refused). Pass `--cleared` only when you were told, or verified, that every `## Waiting` item on the quest and its epics is an outside wait that has cleared, and delete those items in the PR. If it prints a worktree directory after the PR URL, do all work there. Release with `quest start --release <quest>` only if stopping before doing any work. When starting standalone (not dispatched with pre-start advice already settled) and `quest unblocked --json` (or `quest waiting --json` under `--cleared`) marks the quest `advise: true`, run `quest advise --quest <path>` before editing (on any nonzero exit, proceed and note it): apply non-scope refinements directly and record each as an `Agent:` entry in PR `## Decisions`, and pause to ask (or list under `## Waiting` if unable to prompt) on `challenge_settled_decision`, `scope_cut`, any change contradicting the quest's Goal/Plan, a major redesign/split, or `drop`.
2. Implement until complete or blocked, batching known file reads and searches into parallel tool calls. You are blocked once the same check or approach fails twice with no new understanding of why: stop varying it and hand it back as an open decision with what you tried, recommending `/quest-advice` when no fix converges.
3. If complete with no open decisions, push, update the PR description and run `/quest-review`. Otherwise follow the Workspace checkpoint rule before asking or handing back (only this PR’s decisions as `Maintainer:` choices in `## Waiting`). Record answers in PR `## Decisions`.
