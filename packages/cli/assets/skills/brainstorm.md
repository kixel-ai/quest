---
description: Use when the user asks to brainstorm improvements, architecture, deletions, or spikes. Not for scoping a chosen idea (/quest-plan) or implementing a quest (/quest-start).
guide: Model, Questions, Summaries
vision: true
---

Stay read-only until the user picks what to discuss, spike, or send to `/quest-plan`. Build a picked spike as throwaway variants in a throwaway worktree, with no PR or remote write, and report observed results.

- **Brainstorm boldly**: anchor ideas to `VISION.md` when loaded; inspect code, `quest/`, open PRs, history, related repositories, and metrics, leaving out tracked work and challenging undercut quests. Do not self-censor rewrites. Aim for 10x speed and correctness wins, 30-50% less code, and whole bug classes made impossible, with a measurable spike for each high-upside bet.
- **Output** a short, ranked, evidence-backed synthesis that separates recommendations from open questions. Do not start `/quest-plan` interviews unasked; when `/quest-plan` ran this, return to its round two.
