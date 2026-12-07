# m1: visibility, metrics, and CI

## Goal

Ship what doesn't block urgent breakage or the active `kixel.quest` cutover (`m0`), highest priority first: post-cutover visibility and host-metrics follow-ups, session and review telemetry and the metrics and experiments read from it, and the unified Nix-backed CI and caches with the `main -> stable` rollout. Then run the milestone-level code, cost, CI, dependency, docs, instructions, invariants, test, and quest-tree audits, refresh the model routing tables and sandbox checks, and land deferred CLI polish.

## Plan

m1 takes every m0 quest that doesn't block a release. It doesn't require m0, which refills with every filed regression; an audit that should wait for the current release blockers requires `/quest/m0/README.md` itself, which holds it only until m0 first empties, since `quest check` then removes links to a finished milestone.
