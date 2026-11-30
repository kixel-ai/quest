---
description: Use when the user invokes /quest-brainstorm or asks to brainstorm improvements, architecture, deletions, or spikes for the repo or a specific topic. Not for scoping an already-chosen idea into quests (/quest-plan) or implementing a quest (/quest-start).
guide: Model
---

Comprehensively review the current and planned state to surface what is missing, what should be deleted or replaced, and which bold bets are worth spiking. Stay read-only (no repo edits, PRs, or remote writes) unless the user asks to spike or plan; end by letting the user pick what to discuss, spike, or send to `/quest-plan`.

- **Scope**: with no argument, review the whole repository and its quest tree; with a topic, subsystem, problem, or release focus (e.g. a cache-aware routing layer), focus the review there while still checking interactions with the rest of the repo, `quest/`, and downstream consumers.
- **Ground in reality first**: inspect the code, `quest/` tree, open PRs (`quest pr list`), git history, related or consumer repos, and live benchmarks, metrics, or runtime state (read-only) where relevant. Split wide exploration across parallel read-only subagents. Filter out work already tracked or in flight (note overlap briefly so nothing is double-counted), and challenge existing quests whose approach, scope, or priority is undercut.
- **Brainstorm boldly**:
  - **Assume development time is not an obstacle**: do not self-censor rewrites, structural redesigns, formal verification, or new tooling because they look large.
  - **Optimize for speed and correctness, in that order**: the faster we can develop, build, test, and run something, the faster we can make it correct.
  - **Delete and replace over patching**: look for how to delete the current approach, abstraction, or subsystem outright whenever a strictly better design exists.
  - **Focus on shipping a product**: evaluate what real users and downstream consumers actually need (missing capabilities, ergonomics, footguns, reliability, trust, and what unblocks shipping).
  - **Research the state of the art in adjacent fields**: look outside this codebase and ecosystem for techniques, algorithms, architectures, or tools that carry over, verifying they fit the real constraints rather than adopting hype.
  - **Encourage bold spikes**: propose concrete, measurable spikes for high-upside bets when they can materially improve development speed or user experience, not novelty for its own sake.
- **Output**: deliver a concise, evidence-backed, ranked synthesis citing files, measurements, or sources. Separate recommendations from open questions, calling out what to delete or replace, what to spike, what to build, and which existing quests to revise, drop, or reprioritize. Do not jump into `/quest-plan` interviews or multiple-choice prompts until the user reacts or asks to plan.
