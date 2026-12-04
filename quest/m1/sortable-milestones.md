# [M] Support arbitrary sortable milestone names using pure sort order

## Goal

Support arbitrary sortable milestone directory names under `quest/` (such as `0.22.0`, `0.22.x`, `0.23.0`, `backlog`) using pure natural sort order (`comparePaths`) everywhere with no special-casing of the name `m0`: generalize `quest init` audit placement beyond `mN`, allow `quest rm` on any empty, unclaimed milestone directory (keeping `quest/README.md` as the permanent root), and use the first milestone in sort order wherever code or docs currently hard-code `quest/m0/`.

Non-goals: adding custom milestone-order configuration to `quest.toml`, or pinning `m0` ahead of earlier-sorting milestone names.

## Plan

Decided 2026-12-04 (maintainer, `/quest-import` of [kixel-ai/quest#1391](https://github.com/kixel-ai/quest/issues/1391)):
- ✅ Use pure `comparePaths` sort order everywhere with no special case for `m0` and no `quest.toml` milestone-order config (`m0` is just the first milestone alphabetically in `m0`/`m1`/`m2` trees, and a repo using versioned milestones names its release-blocker milestone so it sorts first, e.g. `0-blockers` or `0.0.0`, or prefixes versions after `m`, e.g. `v0.22.x`) (rejected: pinning `m0` first ahead of earlier-sorting names; adding optional `milestones = [...]` in `quest.toml`; keeping `quest/m0/` hard-coded for release gating and bot filing).
- ✅ Generalize `planAudits` (`packages/core/src/core/init.ts`): pick the next existing milestone in `comparePaths` sort order after the lowest open milestone (keeping `m(N+1)` creation for `mN` milestones, and `m0`/`m1` when the tree has no milestones yet); when no later milestone exists after a lowest open non-`mN` milestone, place the missing audit stubs unblocked inside that open milestone (without `Required` on itself, avoiding a cycle) (rejected: failing loud with `InitRefused`; auto-creating `quest/backlog/README.md`).
- ✅ Allow `quest rm` on any empty, unclaimed milestone directory, including `m0`, checking remote claims first as `quest mv` does while keeping `quest/README.md` permanent as the tree root and refusing non-empty or claimed milestones (rejected: keeping `m0` permanent in `quest rm`; deferring milestone retirement).

This quest is the maintainer authorization `AGENTS.md` requires before editing `assets/AGENTS.md`.

Implementation notes:
- **Audit placement (`packages/core/src/core/init.ts`, `planAudits`):** replace the `/^quest\/m(0|[1-9]\d*)\/README\.md$/` filter with all top-level milestone READMEs (`depth(doc.path) === 3 && fileName(doc.path) === "README.md"`), sorted by `comparePaths`. Keep `m(N+1)` auto-creation when the target milestone matches `mN` (or `m0`/`m1` when no milestones exist); for non-`mN` milestones, pick the next existing sorted milestone with `Required` on the lowest open milestone, or if no later milestone exists, place the stubs directly inside that open milestone with no `Required` entry.
- **Milestone removal (`packages/cli/src/move.ts`, `removeQuest`):** keep `quest/README.md` permanent (and keep `permanent()` in `doc.ts` for `isEpic` / `finishedMilestone` so an empty milestone that stays in the tree is not treated as an ordinary leaf quest), while allowing `removeQuest` to remove any depth-3 milestone README/directory when it holds no other quest documents (tracked or untracked) and passes remote claim checks (matching `moveQuest`). Clean up incoming links via `remove()` and surface warnings for plain-text mentions.
- **Drop `quest/m0/` hard-coding in CLI and views:**
  - Update `packages/cli/src/land-watch-flaky.ts` to resolve the first milestone in `comparePaths` sort order (falling back with a clear error only when the base has no milestones) instead of hard-coding `quest/m0/flaky/`.
  - Check `packages/server/` SQL views/UI (`v_milestones`, `ui_milestones`, `packages/server/src/ui/panels.ts`) and `packages/web/src/workflow.ts` (if still present) so milestone ordering uses natural numeric order (`comparePaths` semantics) and any "first milestone" metric/query uses sort order instead of literal `m0`.
- **Docs (`assets/AGENTS.md`, `quest audit`, `quest guide`):** update milestone and audit placement prose to describe sortable milestones and the first-in-sort-order release-blocker milestone rather than hard-coding `m0` and `m(N+1)`.
- **Tests:** exercise dependency inversions (`rules.ts`), CLI ranking (`unblocked`, `waiting`, `ready`), `planAudits` (with `m0`/`m1`, `0.22.0`/`0.22.x`/`0.23.0`/`backlog`, and single open non-`mN` milestone fallback), `quest rm` on empty/non-empty/claimed milestones (including `m0`, verifying `quest/README.md` remains protected), and `land-watch-flaky` targeting the first sorted milestone.

## Closes

- [#1391](https://github.com/kixel-ai/quest/issues/1391)

## Related

- [Hold every PR into stable while main's first milestone holds a quest](/quest/m0/ci/m0-gate.md) - updated to target the first milestone in sort order
- [File release-blocker quests for red nightly suites and release checks](/quest/m0/ci/red-suites.md) - updated to target the first milestone in sort order
