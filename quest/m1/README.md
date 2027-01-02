# m1: telemetry, pruning, and polish

## Goal

Ship what doesn't block urgent breakage or `m0` trust-boundary, merge-queue, and CI velocity work, highest priority first: CLI and server surface pruning (`slim-quest/`), Grok Build harness support (`grok/`), coordinator-skill upgrades (`update-coordinator-skills-post-rollout.md`), telemetry contraction and recurring audits (`mistake-audit.md`, `model-check.md`), external compatibility verification, and non-urgent follow-ups.

## Plan

m1 takes non-breakage pruning, verification, and post-rollout follow-ups ahead of polish (urgent breakage, trust-boundary gaps, pre-release regressions, and `ci/` velocity quests stay in `m0`). It doesn't require m0, which refills with every filed regression; a quest that should wait for the current `m0` set requires `/quest/m0/README.md` itself, which holds it only until m0 first empties, since `quest check` then removes links to a finished milestone.
