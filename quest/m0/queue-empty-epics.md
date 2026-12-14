# [M] Remove completed grouping READMEs in the merge queue

## Goal

When separate PRs finish the last siblings, land the tested tree without an empty unsized epic or a manual retry. Keep sized final tasks intact. [The quota PR](https://github.com/kixel-ai/quest/pull/2033) passed alone but failed when the queue combined it with the other completions.

## Plan

Decided 2026-12-13 (maintainer, /quest-run). ✅ Use the existing quest size and deterministic tree cleanup. Rejected adding a completion marker or relying on a model to interpret plans after the build fails.

- Extend the queue's existing staged quest cleanup. Compare the tree before each pick with its merged result. Work up from removed children, pruning only newly empty, unsized epic READMEs. Never sweep unrelated directories, touch the root or milestones, or delete a parent with a surviving or newly added child.
- Preserve sized work and unresolved obligations, including waits, prerequisites and issue ownership. Leave malformed input or conflicting edits for normal validation. Reuse Quest's finished-link cleanup for removed groups, including prose and newly empty sections. Keep unrelated broken links visible.
- Apply the same rule when repairing a GitHub queue drop by merging the base into the PR. Handle the last-child failure even without a dangling link. Validate the repaired tree before publishing it and requeue through the existing reviewed-head path. A failed repair must hand back without repeat pushes.
- Coordinate with [the land split](https://github.com/kixel-ai/quest/pull/1978). Extend the staged merge in `land.ts` and the active recovery path wherever they live when this starts. Keep this independent of the model fixer being retired.

Reproduce with two sibling PRs that pass separately. Test both orders, a nested cascade, a concurrently added child, and a sized parent whose work becomes ready. Check exact candidate contents, link cleanup, repeated application and the drop-to-requeue path. Confirm a second failure unrelated to the epic still surfaces.

## Required

- [Size existing epic work](/quest/m0/size-epic-work.md)

## Waiting

- Maintainer (action): Before shipping automatic deletion, verify every repository served by the shared watcher has adopted sizing for final tasks. Check nested READMEs on each queued base for unsized work in prose and record which revisions were checked. The watcher applies across repositories independently of their pinned CLI.
