# [S] Prune superseded review layers after the active refactor wave

## Goal

Run a deliberate post-refactor deletion pass across `packages/cli/src/review/` (`9,928` LOC) once `#3103` (`review-reducer-and-sandbox-proofs.md`) and `revert-pre-2996-review-log-shim.md` land, deleting superseded mutable-state, sandbox, worktree, and helper compatibility layers so the review refactor wave delivers a real net LOC reduction.

Non-goals: rewriting the `RoundRecord` reducer (`#2996`), weakening review trust boundaries, modifying `packages/land/src/` (owned by `/quest/m1/slim-quest/prune-land-after-refactors.md`), or changing public CLI flags.

## Plan

Decided 2026-12-30 (maintainer, `/quest-plan` after 24h PR audit showing `review/` staying at `9,928` LOC after `#2996`) and amended 2027-01-01 (maintainer, `/quest-plan` backlog audit): ✅ split the post-refactor deletion pass into separate `review/` and `land/` quests properly gated on `#3103` and `revert-pre-2996-review-log-shim.md` (rather than only `#3000`) so dead-code removal runs cleanly without colliding with active `review/` PRs.

- **Audit and delete dead layers in `packages/cli/src/review/`:**
  - Audit `review.ts` (`809` LOC), `record.ts` (`778` LOC), `seats.ts` (`604` LOC), `state.ts` (`294` LOC), and sandbox/worktree helpers after `#2996`, `#2994`, `#3103`, and `#3017`'s revert to delete obsolete mutable-state glue, retired credential-scan/worktree fallback code, unused exports, and duplicate formatting/helper layers.
- **Verification:**
  - Keep all reducer, stall, sandbox, and review tests green under `just gate`, and report exact before/after `packages/cli/src/review/` production LOC in `## Validation`.

## Required

- [Add stateful RoundRecord + stall model checks and unify reviewer sandbox confinement](/quest/m1/review-reducer-and-sandbox-proofs.md) - PR #3103 unifies stall detection and per-run sandbox directories
- [Revert pre-#2996 review log resume shim](/quest/m1/slim-quest/revert-pre-2996-review-log-shim.md) - deletes `legacy.ts` and updates `reducer.ts`/`state.ts` first

## Related

- [Prune superseded land layers after the state-machine refactor](/quest/m1/slim-quest/prune-land-after-refactors.md) - sibling deletion pass for `packages/land/src/`
