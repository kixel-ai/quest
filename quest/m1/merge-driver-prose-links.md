# [S] Merge link-only edits to the same prose line

## Goal

The quest merge driver resolves a conflicting prose line in a `quest/**` file when each side only changed different Markdown link targets on it, as `quest check --fix` does when a linked quest finishes, so parallel quest PRs no longer conflict on an epic README's prose and the land fixer merges them without a fresh review. Any other change to the same line (added or reworded text, or both sides changing the same link) keeps the conflict markers.

Non-goals: merging added prose; changing the decision-record format.

## Plan

Decided 2026-12-04 (maintainer, `/quest-import` of [#1374](https://github.com/kixel-ai/quest/issues/1374)): ✅ the merge driver alongside [plan-records-in-pr](/quest/m1/plan-records-in-pr.md), which removes most such lines, for epic READMEs that legitimately link quests in prose (rejected: the driver alone; one file per decision).

- Evidence: [moq-dev/moq#10554](https://github.com/moq-dev/moq/pull/10554) rewrote one link in a single-line `Decided` paragraph of `quest/m2/README.md`; during the `0.22.0` push most `m2` PRs conflicted on that line and dropped out of the queue.
- Extend `quest resolve` (see README "Merge quest lists"): tokenize the conflicting line's three versions into text and link targets; resolve only when the text tokens are identical across all three and each target changed on at most one side.
- Verify against a property test: random link rewrites on disjoint links always merge to the same line as applying both rewrites; any text change or same-link edit on both sides always conflicts.

## Closes

- [#1374](https://github.com/kixel-ai/quest/issues/1374)
