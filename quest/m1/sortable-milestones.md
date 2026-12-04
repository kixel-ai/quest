# [M] Support arbitrary sortable milestone names using pure sort order

## Goal

Support arbitrary sortable milestone directory names under `quest/` (such as `0.22.0`, `0.22.x`, `0.23.0`, `backlog`) using pure natural sort order (`comparePaths`) everywhere with no special-casing of the name `m0`: generalize `quest init` audit placement and `quest check --base` audit-stub exemptions beyond `mN`, allow `quest rm` on any empty, unclaimed milestone directory (keeping `quest/README.md` as the permanent root), and use the first milestone in sort order wherever code or docs currently hard-code `quest/m0/`.

Non-goals: adding custom milestone-order configuration to `quest.toml`, pinning `m0` ahead of earlier-sorting milestone names, or gating releases on open milestone quests.

## Plan

Decided 2026-12-04 (maintainer, `/quest-import` of [kixel-ai/quest#1391](https://github.com/kixel-ai/quest/issues/1391)):
- ✅ Use pure `comparePaths` sort order everywhere with no special case for `m0` and no `quest.toml` milestone-order config (`m0` is just the first milestone alphabetically in `m0`/`m1`/`m2` trees, and a repo chooses milestone names in its desired priority order) (rejected: pinning `m0` first ahead of earlier-sorting names; adding optional `milestones = [...]` in `quest.toml`; keeping `quest/m0/` hard-coded for bot filing).
- ✅ Delete `quest/m0/ci/m0-gate.md` (`quest check --release`) so neither milestones nor flaky/red-suite quests gate releases into `stable` (rejected: keeping `m0-gate.md` with `quest rm` and `planAudits` first-milestone guards; keeping only skip-annotation checks in `m0-gate.md`).
- ✅ Generalize `planAudits` (`packages/core/src/core/init.ts`): pick the next existing milestone in `comparePaths` sort order after the lowest open milestone (keeping `m(N+1)` creation for `mN` milestones, and `m0`/`m1` when the tree has no milestones yet); when no later milestone exists after a lowest open non-`mN` milestone, place the missing audit stubs unblocked inside that open milestone (without `Required` on itself, avoiding a cycle) (rejected: failing loud with `InitRefused`; auto-creating `quest/backlog/README.md`).
- ✅ Allow `quest rm` on any empty, unclaimed milestone directory, including `m0`, checking remote claims first as `quest mv` does while keeping `quest/README.md` permanent as the tree root and refusing non-empty or claimed milestones (rejected: protecting `m0` or the first milestone from `quest rm`; deferring milestone retirement).

This quest is the maintainer authorization `AGENTS.md` requires before editing `assets/AGENTS.md` and `assets/land-fix.md`.

Implementation notes:
- **Audit placement (`packages/core/src/core/init.ts`, `planAudits`):** replace the `/^quest\/m(0|[1-9]\d*)\/README\.md$/` filter with all top-level milestone READMEs (`depth(doc.path) === 3 && fileName(doc.path) === "README.md"`), sorted by `comparePaths`. Keep `m(N+1)` auto-creation when the target milestone matches `mN` (or `m0`/`m1` when no milestones exist); for non-`mN` milestones, pick the next existing sorted milestone with `Required` on the lowest open milestone, or if no later milestone exists, place the stubs directly inside that open milestone with no `Required` entry.
- **Queue audit-stub exemption and messages (`packages/cli/src/landed.ts`):** generalize `added()`'s `stub` check (`/^quest\/m\d+\/audit-([^/]+)\.md$/` at `landed.ts:107`) to recognize `audit-<name>.md` directly under any top-level milestone directory (`/^quest\/[^/]+\/audit-([^/]+)\.md$/`) while retaining the filename and `## Audit` checks (including under `--no-stubs`), and update `landed.ts:61`'s message so it does not hard-code `m0` or release-blocker gating.
- **Milestone removal (`packages/cli/src/move.ts`, `removeQuest`):** keep `quest/README.md` permanent (and keep `permanent()` in `doc.ts` for `isEpic` / `finishedMilestone` so an empty milestone that stays in the tree is not treated as an ordinary leaf quest), while allowing `removeQuest` to remove any depth-3 milestone README/directory when it holds no other quest documents (tracked or untracked) and passes remote claim checks (matching `moveQuest`). Clean up incoming links via `remove()` and surface warnings for plain-text mentions.
- **Drop `quest/m0/` hard-coding in CLI, fixer prompt, and views:**
  - Update `packages/cli/src/land-watch-flaky.ts` to resolve the first milestone in `comparePaths` sort order (failing with a clear error only when the base has no milestones) instead of hard-coding `quest/m0/flaky/`.
  - Update `assets/land-fix.md` (`## Flaky tests`, lines 59-61) so the queue fixer keys `disable` on the input quest's path / milestone rather than checking whether `quest/m0/` exists.
  - Check `packages/server/` SQL views/UI (`v_milestones`, `ui_milestones`, `packages/server/src/ui/panels.ts`) and `packages/web/src/workflow.ts` (if still present) so milestone ordering uses natural numeric order (`comparePaths` semantics) and any first-milestone query uses sort order instead of literal `m0`.
- **Docs (`README.md`, `assets/AGENTS.md`, `quest audit`, `quest guide`):** remove the retired `m0`-blocks-releases rule (including `README.md:56`), describe milestones as priority/scheduling buckets ordered by pure `comparePaths` natural sort order across arbitrary names (noting that lowercase names like `backlog` sort before `m0` so repos pick names in priority order), and document the generalized `planAudits` and `quest rm` behavior.
- **Tests:** exercise dependency inversions (`rules.ts`), CLI ranking (`unblocked`, `waiting`, `ready`), `planAudits` (with `m0`/`m1`, `0.22.0`/`0.22.x`/`0.23.0`/`backlog`, and single open non-`mN` milestone fallback), `landed.ts` audit-stub exemption for non-`mN` milestones (with and without `--no-stubs`), `quest rm` on empty/non-empty/claimed milestones (including `m0`, verifying `quest/README.md` remains protected), and `land-watch-flaky` targeting the first sorted milestone.

## Closes

- [#1391](https://github.com/kixel-ai/quest/issues/1391)

## Related

- [File first-milestone quests for red nightly suites and release checks](/quest/m0/ci/red-suites.md) - updated to target the first milestone in sort order without release gating
