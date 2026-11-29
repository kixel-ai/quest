# Tree audit

Goal: every outstanding quest agrees with other quests and the code, and sits in the right milestone.

Look for:
- **Disagreements**: goals or plans contradicting each other, code, or docs.
- **Conflicts**: incompatible edits or ordering dependencies missing a `Required` link.
- **Misaligned priorities**: milestone mismatches or missing cross-milestone dependencies.
- **Stale or obsolete quests**: completed work, cleared blockers, dead references, or solved/superseded problems.

Split large trees across parallel subagents returning findings with evidence (path, line, commit). Apply factual corrections and already-decided changes using `quest mv` and `quest rm` (fixing reported mentions). Moving milestones, deleting quests whose problem remains real, and unresolved scope/priority/API choices are maintainer decisions, never factual corrections. Report each change with its evidence.
