# m2: scale

## Goal

Feed production dashboards into ClickHouse's measurement loop, fold cached full nightlies directly into the `main` merge queue, and land long-horizon cross-repo integrations (`kixel.ai` mesh review, `rust2` `vango` inner-loop guidance, and the `moq-dev/moq` legacy Nix cache alias).

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan` backlog audit): ✅ drop `m2`'s blanket `## Required` on `/quest/m1/README.md` (rejected: keeping `m2` deadlocked until every parked, recurring, and multi-month `m1` quest finishes). `m2` still sorts after `m0` and `m1`; each `m2` quest declares its own prerequisites or `## Parked` gate.
