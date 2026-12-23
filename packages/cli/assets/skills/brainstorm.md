---
description: Use when the user asks to brainstorm improvements, architecture, deletions, or spikes. Not for scoping a chosen idea (/quest-plan) or implementing a quest (/quest-start).
guide: Model, Summaries, Questions
---

Review the current and planned state to surface what to delete or replace, what is missing, and which bold bets are worth spiking. Stay read-only (no repo edits, PRs, or remote writes) until the user picks what to discuss, spike, or send to `/quest-plan`. Once the user picks a spike (or asks for one right away), build quick throwaway variants (2-3 when useful) in a throwaway worktree with no PR or remote write, report observed results to inform their pick, and hand any keeper to `/quest-plan`.

- **Two sources**: unless this session is itself delegated, start an independent second brainstorm before your own research, and hold the synthesis until it returns.
  - Use one async `delegate_task` (`role: "research"`, `isolation: "shared"`) on the first runnable `quest models L --role advice` entry from a different model family than yours, setting `target` provider, model, and effort (`agy` -> `antigravity`, `thought_level`).
  - Brief it to run `/quest-brainstorm` as a delegated, read-only session on the user's topic or Goal, in their words with their constraints. Share none of your findings, leanings, or options.
  - Merge once, without debate rounds, after checking any claim that would change your recommendation. If no such model can run or it fails, say so and continue alone.
- **Scope & grounding**: with no argument, review the whole repo and `quest/`; with a topic, focus there plus its interactions. Inspect code, `quest/`, open PRs (`quest pr list`), history, related repos, and metrics. Filter out tracked or in-flight work and challenge undercut quests.
- **Brainstorm boldly**: assume development time is not an obstacle (do not self-censor large rewrites or redesigns); optimize for speed and correctness, in that order, forcing 10x targets (merge gates and hot paths 10x faster, 30-50% fewer lines with the same observable behavior, whole bug classes eliminated by code-level proofs, simulation, or invariants, dropped C dependencies or layers); focus on shipping what real users and downstream consumers need; research state-of-the-art techniques from adjacent fields that fit real constraints; and propose concrete, measurable spikes for high-upside bets.
- **Output**: end with a concise, evidence-backed, ranked synthesis noting what both sources found, what only one did, and where they disagree, and separating recommendations from open questions (what to delete/replace, spike, build, or revise/drop in `quest/`). Do not start `/quest-plan` interviews before the user asks; when `/quest-plan` ran this, return to its round two.
