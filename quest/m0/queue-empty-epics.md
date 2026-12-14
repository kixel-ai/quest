# [M] Remove completed grouping READMEs in the merge queue

## Goal

Opt each repository into deterministic merge-queue cleanup of newly empty, unsized grouping epic READMEs via `[land]` in `quest.toml` (default off) so repositories can size their own final-work epics and enable automatic cleanup independently without a fleet-wide audit flag-day. When enabled on the base branch and separate PRs finish an epic's last siblings, land the tested tree without an empty unsized epic or a manual retry while keeping sized final tasks intact. [The quota PR](https://github.com/kixel-ai/quest/pull/2033) passed alone but failed when the queue combined it with the other completions.

## Plan

Decided 2026-12-13 (maintainer, /quest-run). ✅ Use the existing quest size and deterministic tree cleanup. Rejected adding a completion marker or relying on a model to interpret plans after the build fails.

Decided 2026-12-13 (maintainer, /quest-import). ✅ Per-repo `[land]` boolean opt-in in `quest.toml` (default off, e.g. `prune_empty_epics`, parsed in `packages/core/src/core/manifest.ts` and read by `packages/land/` from the base commit's `quest.toml` like `[land.generated]`). Rejected: Proposal 1's `## Plan` structural guard alone (pure-grouping epics like [#2033](https://github.com/kixel-ai/quest/pull/2033)'s `github-quota/README.md` and `adversarial-breaker/README.md` hold shared decisions in `## Plan` and still fail `quest check` if left behind); keeping the fleet-wide watched-base audit wait ([kixel-ai/dotfiles#1125](https://github.com/kixel-ai/dotfiles/issues/1125)).

- Add a boolean `[land]` option (default `false`, e.g. `prune_empty_epics`) to `ManifestLand` in `packages/core/src/core/manifest.ts` and document it alongside `[land.generated]`. Read it from the target base commit's `quest.toml` (defaulting to `false` when absent, never from a PR's manifest or earlier queued picks), so each watched base branch (including release branches) opts in independently.
- When enabled on the base, extend `prune()` in `packages/land/src/land.ts` (shared by `MergeWorktree.merge()` for own-queue batches and `mergeBase()`). Compare the tree before each pick with its merged result and work up from removed children, pruning only newly empty, unsized epic READMEs. Never sweep unrelated directories, touch the root or milestones, or delete a parent with a surviving or newly added child.
- Preserve sized work and unresolved obligations, including waits, prerequisites and issue ownership. Leave malformed input or conflicting edits for normal validation. Reuse Quest's finished-link cleanup for removed groups, including prose and newly empty sections. Keep unrelated broken links visible.
- When enabled on the base, apply the same rule in `packages/land/src/land-recovery.ts` when repairing a GitHub queue drop by merging the base into the PR. Handle the last-child empty-epic failure (`quest title must be '# [XS|S|M|L|XL] Title'` when an unsized epic loses its last child) even without a dangling link. Validate the repaired tree before publishing it and requeue through the existing reviewed-head path. A failed repair must hand back without repeat pushes.

Reproduce with two sibling PRs that pass separately. Test default-off opt-in (including ignoring a PR's own `quest.toml` toggle) vs base opt-in, both pick orders, a nested cascade, a concurrently added child, a sized parent whose work becomes ready, and an unsized pure-grouping epic carrying a `## Plan` section. Check exact candidate contents, link cleanup, repeated application and the drop-to-requeue path. Confirm a second failure unrelated to the epic still surfaces.

## Closes

- [#2083](https://github.com/kixel-ai/quest/issues/2083)

## Related

- [kixel-ai/dotfiles#1125](https://github.com/kixel-ai/dotfiles/issues/1125) - superseded fleet-wide watched-base audit wait
- [kixel-ai/dotfiles#1132](https://github.com/kixel-ai/dotfiles/pull/1132) - dotfiles plan pivoting from a fleet-wide audit to per-repo sizing and quest pin bump
