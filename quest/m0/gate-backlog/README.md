# Gate admission backpressure and long-wait support

## Goal

Prevent coordinator agent admission from flooding `quest gate`'s CPU queue beyond what the host can drain, and give agents a supported way to run gated commands whose queue wait plus execution time exceeds harness foreground Bash caps without losing exit status or leaking queued/running work on abandonment.

Non-goals: capping agents by hardcoded counts or host load polling, or reintroducing a detached agent launcher (`quest agent` is deleted by [delete-worktree-and-agent.md](/quest/m1/slim-quest/delete-worktree-and-agent.md)).

## Plan

Decided 2026-12-13 (maintainer, `/quest-import` of [#1981](https://github.com/kixel-ai/quest/issues/1981)): ✅ ship both CPU-backlog backpressure in `quest gate admit` and supported background/async wait handling for long gated commands (updating `assets/CONTEXT.md`'s foreground gating rule) as two independent quests (rejected: backpressure only; closing and keeping admission memory-only).

This epic finishes once both children land and are verified.

## Closes

- [#1981](https://github.com/kixel-ai/quest/issues/1981)
