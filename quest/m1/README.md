# m1: audits and polish

## Goal

Run the milestone-level code, cost, CI, dependency, docs, instructions, invariants, test, and quest-tree audits, refresh the model routing tables and sandbox checks, and land deferred CLI polish once `m0` completes.

## Plan

Amended 2026-12-01 (maintainer, `/quest-plan`, see [visibility epic](/quest/m0/visibility/README.md)): deleted the `m1` T3Code-replacement agent scheduler, host control plane, interactive web prompt runner, GitHub forwarder, alert triage, web push, and `quest host` CI control-plane quests; agents continue running through T3Code + skills and the merge queue stays on the self-hosted CI/land host via `quest land`.

## Required

- [m0: visibility, metrics, and CI](/quest/m0/README.md) - completes before the milestone audits run
