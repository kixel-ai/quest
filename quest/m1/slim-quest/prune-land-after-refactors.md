# [S] Prune superseded land layers after the state-machine refactor

## Goal

Run a deliberate post-refactor deletion pass across `packages/land/src/` (`10,290` LOC) once `land-pure-state-machine-and-model-check.md` and `#3000` land, deleting superseded scheduling, recovery, event, and compatibility branches so the `packages/land` state-machine lift delivers a real net LOC reduction.

Non-goals: weakening landing trust boundaries, modifying `packages/cli/src/review/` (owned by `/quest/m1/slim-quest/prune-review-after-refactors.md`), or changing public CLI flags or GitHub Actions queue workflows.

## Plan

Decided 2026-12-30 (maintainer, `/quest-plan` after 24h PR audit) and amended 2027-01-01 (maintainer, `/quest-plan` backlog audit): ✅ split the post-refactor pruning pass into separate `review/` and `land/` quests properly gated on their active refactors so deletion runs cleanly without colliding with `land-pure-state-machine-and-model-check.md`.

- **Audit and delete dead layers in `packages/land/src/`:**
  - Audit `land-queue.ts` (`2,200` LOC), `land-watch.ts` (`1,562` LOC), `land.ts` (`996` LOC), and `land-recovery.ts` (`945` LOC) after the pure state-machine lift to remove duplicated scheduling/recovery glue, retired event/compat branches, dead helpers, and unused exports.
- **Verification:**
  - Keep all state-machine model checks (`land-model.test.ts`) and `packages/land/test/` suites green under `just gate`.
  - Report exact before/after `packages/land/src/` production LOC in `## Validation`.

## Required

- [Lift land-queue, land-recovery, and land-watch into a pure state machine and model check](/quest/m0/land-pure-state-machine-and-model-check.md) - rewrites `land-queue.ts`, `land-watch.ts`, and `land-recovery.ts` into the pure reducer
- [Simplify run and yolo skills onto quest next --apply](/quest/m1/cli-redesign/simplify-coordinator-skills.md) - PR #3000 retires legacy coordinator paths

## Related

- [Prune superseded review layers after the active refactor wave](/quest/m1/slim-quest/prune-review-after-refactors.md) - sibling deletion pass for `packages/cli/src/review/`
