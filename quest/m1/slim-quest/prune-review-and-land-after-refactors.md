# [M] Prune superseded review and land layers after the active refactor wave

## Goal

Run a deliberate post-refactor deletion pass across `packages/cli/src/review/` (`9,928` LOC) and `packages/land/src/` (`9,741` LOC) once `#2994`, `#3000`, and `#3002` land, deleting superseded mutable-state/sandbox/coordinator/queue compatibility paths and duplicate helpers so the recent refactor wave delivers a real net LOC reduction.

Non-goals: rewriting the `RoundRecord` reducer (`#2996`), weakening review or landing trust boundaries, or changing public CLI flags.

## Plan

Decided 2026-12-30 (maintainer, `/quest-plan` after 24h PR audit showing `+3,129` net production TS LOC and `review/` staying at `9,928` LOC after `#2996`):

- ✅ Schedule a dedicated post-refactor deletion pass under `m1/slim-quest/` gated on the active refactor PRs (`#2994`, `#3000`, `#3002`) so it removes dead layers cleanly without merge churn (rejected: letting refactors leave legacy scaffolding behind; running deletion mid-flight against open PRs touching the same files).
- **Review (`packages/cli/src/review/`)**: audit `review.ts` (`800` LOC), `record.ts` (`777` LOC), `seats.ts` (`604` LOC), `state.ts` (`274` LOC), and sandbox/worktree helpers after `#2996` and `#2994` to delete obsolete mutable-state glue, retired credential-scan/worktree fallback code, and duplicate formatting/helper layers.
- **Land (`packages/land/src/`)**: audit `land-queue.ts` (`2,109` LOC), `land-watch.ts` (`1,497` LOC), `land.ts` (`981` LOC), and `land-recovery.ts` (`881` LOC) after `#3002` extracts `land-queue-kernel.ts` to delete duplicated scheduling/recovery logic, retired event/compat branches, and unused exports.
- Keep all reducer, state-machine model-check, sandbox, and landing tests green under `just gate`, and report exact before/after production LOC in `## Validation`.

## Required

- [Isolate reviewers in remote-free Git snapshots](/quest/m1/cli-redesign/review-isolated-snapshot.md) - open PR `#2994` rewrites review sandbox and worktree plumbing
- [Simplify run and yolo skills onto quest next --apply](/quest/m1/cli-redesign/simplify-coordinator-skills.md) - open PR `#3000` retires legacy coordinator paths
- [Model-check Quest's core state machines and add fast-check property suites](/quest/m1/verify-state-machines.md) - open PR `#3002` extracts `land-queue-kernel.ts`
