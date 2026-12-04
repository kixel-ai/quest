# m1: visibility, metrics, and CI

## Goal

Ship what doesn't block a release, highest priority first: the ClickHouse visibility layer at `kixel.quest`, session and review telemetry and the metrics and experiments read from it, and the unified Nix-backed CI and caches with the `main -> stable` rollout. Then run the milestone-level code, cost, CI, dependency, docs, instructions, invariants, test, and quest-tree audits, refresh the model routing tables and sandbox checks, and land deferred CLI polish.

## Plan

Amended 2026-12-01 (maintainer, `/quest-plan`, see [visibility epic](/quest/m0/visibility/README.md)): deleted the `m1` T3Code-replacement agent scheduler, host control plane, interactive web prompt runner, GitHub forwarder, alert triage, web push, and `quest host` CI control-plane quests; agents continue running through T3Code + skills and the merge queue stays on the self-hosted CI/land host via `quest land`.

Amended 2026-12-02 (maintainer, `/quest-run` on [kixel-ai/quest#1176](https://github.com/kixel-ai/quest/pull/1176#issuecomment-7331857552)): ✅ m1 takes every m0 quest that doesn't block a release and leads with visibility, metrics, and CI (rejected: keeping the `stable` rollout chain or the visibility epic in m0). m1 no longer requires m0, which refills with every filed regression; an audit that should wait for the current release blockers requires `/quest/m0/README.md` itself, which holds it only until m0 first empties, since `quest check` then removes links to a finished milestone.
