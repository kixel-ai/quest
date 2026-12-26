# [M] Prune bidirectional quest deletions and moves in quest-land and carry review in base-merge

## Goal

Eliminate `quest-check` merge-queue drops, wasted bisections, and protected-path re-review loops caused by concurrent quest deletions or moves between `main` and a PR branch, by:

1. Extending `MergeWorktree.merge()` in `packages/land/src/land.ts` so batch candidate assembly handles both directions of concurrent quest lifecycle edits—pruning dangling links in base-added/modified quests that point at quests the PR deletes (`removedQuests`), and rewriting links in PR-added/modified quests that point at quests the base moved/renamed since fork.
2. Teaching `packages/cli/src/pr/base-merge.ts` to recognize deterministic `prune()` edits (finished-quest link drops, moved-quest link rewrites, emptied grouping epics, and link-only deleted-quest settlements) on clean base merges so writer PRs touching protected paths keep their `quest review` status across deterministic quest cleanup (eliminating [kixel-ai/quest#2574](https://github.com/kixel-ai/quest/pull/2574)'s re-review loop).

Non-goals: masking a PR's own pre-existing broken or mistyped quest link, executing untrusted repository code during `base-merge.ts` verification, or changing `quest check` rules.

## Plan

Decided 2026-12-26 (maintainer, `/quest-plan` merge-conflict & CI failure audit): ✅ fix both the one-way `finishedQuests()` blind spot in `packages/land/src/land.ts` and the clean-merge verifier gap in `packages/cli/src/pr/base-merge.ts` using one shared deterministic quest-pruning rule over git tree objects (rejected: relying on `land-recovery.ts` to fix dangling links *after* a full queue build fails and bisects; loosening `quest check` in CI).

Root causes verified in telemetry and code:
- `finishedQuests(dir, head)` (`packages/land/src/land.ts:686`) diffs only `head...HEAD` with `--find-renames --diff-filter=D`. When a PR finishes and deletes `quest/X.md` while `main` concurrently adds or edits `quest/Y.md` linking to `/quest/X.md`, `assemble()` leaves the dangling link intact in the candidate tree. CI then fails `quest-check`, blows up the batch, drops the PR, and `land-recovery.ts` immediately fixes it via `fixEdits()` and requeues (observed repeatedly on [moq-dev/moq#14209](https://github.com/moq-dev/moq/pull/14209), [#14184](https://github.com/moq-dev/moq/pull/14184), [#14069](https://github.com/moq-dev/moq/pull/14069), [#13966](https://github.com/moq-dev/moq/pull/13966)).
- Because `finishedQuests()` passes `--find-renames --diff-filter=D`, a quest that `main` moved (`R`) since fork is excluded from `finishedQuests()` and left dangling.
- When `quest-land` or an author merges `main` and applies deterministic quest pruning on a PR that also touches a protected path (`.github/workflows/`, `.github/actions/`, `CODEOWNERS`), `base-merge.ts` only accepts `git merge-tree` + `quest resolve` + `[land.generated]`, so `unreviewedHead()` rejects the merge and forces a full `/quest-review` ([kixel-ai/quest#2574](https://github.com/kixel-ai/quest/pull/2574)).

Implementation:

- **Bidirectional pruning & rename rewriting in `packages/land/src/land.ts`**:
  - Keep strict separation so a PR's *own* broken link is never silently erased:
    - **Base-deleted quests (`head...HEAD`, `--diff-filter=D`)**: prune dangling links across quest files modified/added on the PR side (existing behavior).
    - **PR-deleted quests (`removedQuests(dir)`, i.e. quests deleted by `head` relative to `HEAD`)**: prune dangling links **only** in quest files that `HEAD` added or modified since the merge base (`git diff --name-only ${head}...HEAD -- quest`), never in files untouched by `HEAD` (where a dangling link to the PR's own deleted quest is the PR's bug to fix).
    - **Moved quests (`--find-renames --diff-filter=R`)**: rewrite links targeting the old path to the new path in both directions — base-moved quests referenced by PR-added/modified quest files and PR-moved quests referenced by base-added/modified quest files — using `@kixel-ai/quest-core/edit`'s `move()` helper whenever the rename maps unambiguously.
  - Run `emptiedEpics` after both link-pruning and rename passes so dropping a base-added quest's last `## Required` link still prunes any newly emptied grouping epic cleanly.
  - Preserve the existing `keepsTree()` check when `settledDeleted` applies, and record clear squash commit notes for rewritten/pruned files.
- **Deterministic prune carry in `packages/cli/src/pr/base-merge.ts`**:
  - Extract the pure in-memory tree-pruning step (operating strictly on `committedSources` blobs—never running repo code or hooks) so `base-merge.ts` can verify a clean 2-parent merge whose tree equals `git merge-tree` + `quest resolve` + deterministic quest pruning (`finishedQuests` + symmetric `removedQuests` on base-edited files + base-moved rewrites + `emptiedEpics` when `theirs`'s `quest.toml` does not set `prune_empty_epics = false` + `settleDeleted`) plus `[land.generated]` when `allowGenerated` is true.
  - Keep symlink/submodule refusals and `theirs`-only manifest/attributes trust invariants intact.
- **Tests & verification**:
  - Add unit tests in `packages/land/test/land-epics.test.ts` and `packages/land/test/land-queue-batch.test.ts` covering: (a) PR deletes quest Q while `main` adds quest Y linking to Q -> candidate assembles clean with link dropped in Y; (b) PR deletes quest Q while leaving an existing link in untouched quest Z -> NOT silently pruned (`quest check` still catches the PR's omission); (c) `main` moves quest Q -> Q' while PR adds link to Q -> link rewritten to Q' in candidate.
  - Add unit tests in `packages/cli/test/base-merge.test.ts` verifying review carry across deterministic prune merges (including protected-path PRs) and rejecting non-deterministic edits outside quest pruning.
  - Run `just check` and `just test`.

## Related

- [Split packages/manifest from core and decouple packages/land from cli](/quest/m1/conflict-decoupling/split-core-and-decouple-land-from-cli.md) - shared local quest/base-merge helper boundary
