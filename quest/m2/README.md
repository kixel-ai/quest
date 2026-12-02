# m2: scale

## Goal

Feed production dashboards into ClickHouse's measurement loop and fold cached full nightlies directly into the `main` merge queue once `m0` and `m1` complete.

## Plan

Amended 2026-12-01 (maintainer, `/quest-plan`, see [visibility epic](/quest/m0/visibility/README.md)): deleted multi-host agent-mesh and T3-replacement onboarding quests (`capabilities.md`, `mesh.md`, `teammates.md`) since `kixel.quest` is focused on visibility and metrics rather than agent orchestration.

## Required

- [m1: visibility, metrics, and CI](/quest/m1/README.md) - completes first
