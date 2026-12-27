# CLI and internal API simplification

## Goal

Simplify Quest's CLI surface and internal TypeScript boundaries across `packages/protocol`, `packages/core`, `packages/github`, `packages/cli`, `packages/server`, and `packages/land` so agents need fewer turns, overlapping commands collapse into one unambiguous shape, and stringly-typed or split-state misuse becomes unrepresentable.

Non-goals: breaking `quest gate <cmd>` callers or changing model ladders.
