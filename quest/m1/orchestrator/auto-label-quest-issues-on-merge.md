# [S] Apply the quest label automatically when quest-planning PRs merge

## Goal

Automatically ensure open GitHub issues named under `## Closes` of newly added or edited `quest/**/*.md` files receive the `quest` label at merge time in `quest-land` and immediate `quest pr land` merges, and remove manual post-merge labeling from `/quest-import`, keeping the `quest` label strictly aligned with `main`.

Non-goals: labeling issues at queue time before merge (which would require unmerged-close rollback logic), applying `quest` to inline `Fix` PRs that add no quest file (PR coverage is handled separately by [kixel-ai/quest#2660](https://github.com/kixel-ai/quest/issues/2660)), changing `quest check --issues`'s invariant, or labeling armed auto-merge / GitHub merge-queue landings in repositories without a `quest-land` daemon (those remain covered by `quest issues`'s `ownedInBase` surface).

## Plan

Decided 2026-12-26 (maintainer, `/quest-import`): ✅ apply the `quest` label at merge time in `quest-land` (raising `watchPermissions()` to `issues: "write"` behind a pre-upgrade App installation grant) and on immediate `quest pr land` merges from `## Closes` links in added/edited quest files, and update `packages/cli/assets/skills/import.md` after a cross-host transcript audit (rejected: labeling at queue time in `quest pr ready`/`land` with unmerged-close cleanup; keeping App at `issues: read` only; keeping manual labeling in `/quest-import`).

Implementation:

- **Extract owned issues from merged quest files (`packages/core/` or `packages/github/`)**:
  - Share one pure helper that parses added/modified quest Markdown files in a merged PR's diff (under the repository's quest prefix) using the existing quest parser, extracts same-repository `## Closes` issue numbers, and deduplicates them. Ignore removed quest files, cross-repository links, and non-`## Closes` references (`## Related`, PR body prose).
- **Raise `quest-land` App permissions & apply `quest` on merge (`packages/land/src/land-watch.ts`, `packages/land/src/land-queue.ts`, `docs/merge-queue.md`)**:
  - Raise `watchPermissions()` (`packages/land/src/land-watch.ts:1313`) from `issues: "read"` to `issues: "write"` in own-queue mode, and add `issues: "write"` in GitHub merge-queue mode where `quest-land` reconciles merged PRs. Update `docs/merge-queue.md` (alongside the existing `Issues: read` rollout note) to document `issues: write` and its pre-upgrade App installation grant.
  - Right after a PR lands on the default branch in `quest-land`, label each open same-repository issue named in `## Closes` of its added/edited quest files with `quest` (idempotent when already labeled; resolve/create the `quest` label cleanly).
  - Never block or fail a completed merge on a transient GitHub label error: log a warning and retry once, and reconcile any remaining unlabeled open issues owned by base `quest/` `## Closes` entries on subsequent `quest-land` passes so transient 5xx failures self-heal without manual intervention.
- **Immediate `quest pr land` merges (`packages/cli/src/pr/hold.ts`)**:
  - Whenever `quest pr land` (`packages/cli/src/pr/hold.ts:641`) finishes with outcome `merged` (whether via `--direct` or an immediate clean merge without `--direct`), apply the `quest` label to each open same-repository `## Closes` issue from the PR's added/edited quest files. Armed auto-merge and GitHub merge-queue landings without a `quest-land` daemon are explicitly unsupported by the CLI side (covered instead by `quest issues`'s `ownedInBase` output).
- **Update `/quest-import` skill (`packages/cli/assets/skills/import.md`)**:
  - Per `AGENTS.md`, run a cross-host transcript audit of recent `/quest-import` sessions before editing `packages/cli/assets/skills/import.md` (maintainer explicitly approved this planned skill edit on 2026-12-26). Remove the instruction to manually label planned keepers `quest` on PR open or merge once automated merge-time labeling ships, keeping `packages/cli/test/skills.test.ts` green.
- **Tests (`packages/land/test/`, `packages/cli/test/`)**:
  - Add unit tests covering:
    1. A merged `quest-import/*` or `quest-plan/*` PR adding/editing quest files with `## Closes` labels each open referenced issue with `quest` and skips already-labeled or closed issues (both in `quest-land` and immediate `quest pr land` merges, with and without `--direct`).
    2. A merged PR deleting a quest file or modifying non-quest files touches no issue labels; cross-repo `## Closes` links are ignored.
    3. A PR dropped or closed unmerged never applies `quest`.
    4. A transient 502 on post-merge labeling does not fail the merge and is healed by subsequent reconciliation.
    5. `watchPermissions()` requests `issues: "write"` in every mode that labels.
  - Run `just check` and `just test`.

## Waiting

- Maintainer (action): grant `Issues: write` on the Kixel Quest GitHub App installation before upgrading `quest-land` (verify the App installation lists `Issues: Read & write` so `watchPermissions()` can mint tokens without stalling the queue)

## Closes

- [#2661](https://github.com/kixel-ai/quest/issues/2661)

## Related

- [kixel-ai/quest#2660](https://github.com/kixel-ai/quest/issues/2660) - read-only `quest issues` filtering for PR-covered open issues and `ownedInBase`
