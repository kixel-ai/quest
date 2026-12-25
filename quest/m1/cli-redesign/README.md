# CLI and internal API simplification

## Goal

Simplify Quest's CLI surface and internal TypeScript boundaries across `packages/protocol`, `packages/core`, `packages/github`, `packages/cli`, `packages/server`, and `packages/land` so agents need fewer turns, overlapping commands collapse into one unambiguous shape, and stringly-typed or split-state misuse becomes unrepresentable.

Non-goals: breaking `quest gate <cmd>` callers, changing model ladders, or duplicating in-flight work in [coordinator-fleet-scheduling.md](/quest/m0/coordinator-fleet-scheduling.md), [iterate-queue-guard-and-thrash.md](/quest/m0/iterate-queue-guard-and-thrash.md), [#2495](https://github.com/kixel-ai/quest/pull/2495), [drop-review-courtroom-and-advise.md](/quest/m0/drop-review-courtroom-and-advise.md), [drop-transcript-forensics.md](/quest/m0/drop-transcript-forensics.md), or [cli-hooks-drift-and-orphan-guards.md](/quest/m1/cli-hooks-drift-and-orphan-guards.md).
