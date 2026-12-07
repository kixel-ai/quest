---
description: Internal skill to settle open decisions through an interactive design-tree interview.
guide: Questions
---

Interview the user until you reach a shared understanding.
Map material decisions as a dependency tree and work in rounds: batch every decision whose prerequisites are settled (the frontier) into multi-question calls up to the tool's per-call cap (per Questions) with each decision as its own question, opening each question with the settled choices it depends on. Defer dependent questions to later rounds.

- Look up facts yourself before asking (use a subagent only for broad searches, without stalling the frontier); leave decisions to the user.
- Challenge conflicts with settled decisions, existing quests, or existing design.
- Done when the frontier is empty and nothing is silently assumed. Record each settled decision and its reason in the calling skill's paper trail, marking the pick with `✅` and rejected choices explicitly (e.g. `✅ m0 (rejected: m1, m2)`).
