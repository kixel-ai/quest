# [S] Merge link-only edits to the same prose line

## Goal

The quest merge driver resolves a conflicting prose line in a `quest/**` file when each side only changed different Markdown link targets on it, as a quest's completion PR does after `quest check` reports the link to its finished quest, so parallel quest PRs no longer conflict on an epic README's prose and the land fixer merges them without a fresh review. Any other change to the same line (added or reworded text outside links, or both sides changing the same link) keeps the conflict markers.

Non-goals: merging added prose; changing the decision-record format.

## Plan

Decided 2026-12-04 (maintainer, `/quest-import` of [#1374](https://github.com/kixel-ai/quest/issues/1374)): ✅ the merge driver alongside the planning-skill rule in #1374's other quest (`plan-records-in-pr`), which removes most such lines, for epic READMEs that legitimately link quests in prose (rejected: the driver alone; one file per decision).

- Evidence: [moq-dev/moq#10554](https://github.com/moq-dev/moq/pull/10554) rewrote one link in a single-line `Decided` paragraph of `quest/m2/README.md`; during the `0.22.0` push most `m2` PRs conflicted on that line and dropped out of the queue.
- Extend `quest resolve` (see README "Merge quest lists"): tokenize the conflicting line's three versions into text and whole `[label](target)` links, since a completion PR usually rewrites both (`[foo](/quest/m2/foo.md)` becomes `[#10](https://.../pull/10)`); resolve only when the text outside links is identical across all three and each link changed on at most one side.
- The merge skill already counts a merge-driver-resolved base merge as needing no re-review; confirm the land fixer's path treats it the same, or the Goal's "without a fresh review" is unmet.
- Verify against a property test: random rewrites of disjoint links (label and target) always merge to the same line as applying both rewrites; any text change outside links or same-link edit on both sides always conflicts.

## Closes

- [#1374](https://github.com/kixel-ai/quest/issues/1374)
