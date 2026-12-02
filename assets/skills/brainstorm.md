---
description: Use when the user invokes /quest-brainstorm or asks to brainstorm improvements, architecture, deletions, or spikes for the repo or a specific topic. Not for scoping an already-chosen idea into quests (/quest-plan) or implementing a quest (/quest-start).
guide: Model, Coordination, Summaries, Questions
---

Review the current and planned state to surface what to delete or replace, what is missing, and which bold bets are worth spiking. Stay read-only (no repo edits, PRs, or remote writes) until the user picks what to discuss, spike, or send to `/quest-plan`. If asked to spike right away, use a throwaway worktree with no PR or remote write, report measured results, and hand any keeper to `/quest-plan`.

- **Scope & grounding**: with no argument, review the whole repo and `quest/`; with a topic, focus there plus its interactions. Inspect code, `quest/`, open PRs (`quest pr list`), history, related repos, and metrics (split broad read-only research across subagents). Filter out tracked or in-flight work and challenge undercut quests.
- **Brainstorm boldly**: assume development time is not an obstacle (do not self-censor large rewrites or redesigns); optimize for speed and correctness, in that order; focus on shipping what real users and downstream consumers need; research state-of-the-art techniques from adjacent fields that fit real constraints; and propose concrete, measurable spikes for high-upside bets.
- **Output**: end with a concise, evidence-backed, ranked synthesis separating recommendations from open questions (what to delete/replace, spike, build, or revise/drop in `quest/`). Do not start `/quest-plan` interviews before the user asks.
