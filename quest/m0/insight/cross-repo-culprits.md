# [S] Maintainers remove or correct the breakages the index records

## Goal

A maintainer of a breakage's culprit repository, or of its fix's, can remove or correct a breakage the index recorded from a merged fix's `## Caused by` line, including one whose fix is in another repository. Today only a host's sender, or a culprit-repository maintainer, replaces a row under its key, and the index's own rows (sender 0) have no sender to ask, so a wrong line stays recorded for good.

## Plan

[kixel-ai/quest#1140](https://github.com/kixel-ai/quest/pull/1140) records lines naming a culprit in another repository (`fix_repository` and `replaces_repository` by repository ID, shown and counted only for who reads both) and left removal here.

- Removal goes through the posts log like every breakage write, so a rebuild replays it after the index's upload: a new post kind naming the culprit repository's ID and the row's key, derived in that repository's object as a `DELETE`, and indexed under that repository in `posts_by_repository`.
- Authority is checked when the removal is accepted: the person maintains the culprit's repository, or the fix's (`fix_repository`, else the culprit's).
- A correction is a removal, then an edit of the fix's `## Caused by`: the index reads a landed fix's lines only once (`indexed_fixes`), and `store` refuses a host's copy naming another repository's fix, so removing a row also clears its fix's mark, and the fix's next read appends its edited lines.

Tests: a maintainer of either repository removes a cross-repository row and it stays removed across a rebuild; someone maintaining neither is refused.

## Waiting

- Maintainer: Where does a maintainer remove a breakage?
  - A Remove button on each breakage /factory lists, for maintainers of either repository (Recommended) - the page already shows the row and who is signed in, with no new CLI surface
  - A `quest records remove <repository> <key>` command posting to `/records` - scriptable, but a maintainer must find the row's key first
  - Both - covers scripted cleanups too, at twice the surface

## Related

- [Finder](/quest/m0/insight/finder.md) - same-repository breakages from the indexed body
