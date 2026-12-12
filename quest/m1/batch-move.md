# [S] Support batch moves in quest mv

## Goal

Accept multiple quest or epic moves in a single `quest mv` invocation, planning and validating every move and remote claim up front against one quest-tree snapshot before touching the working tree or git index, rewriting all root-absolute links in one pass, and running `quest check` once at the end.

Non-goals: bypassing claim checks, permanent-milestone guards, self-holding cleanup, or plain-text mention warnings; adding a `--no-check` mode; or modifying `quest rm`.

## Plan

Decided 2026-12-11 (maintainer, `/quest-import` on [kixel-ai/quest#1842](https://github.com/kixel-ai/quest/issues/1842)):

- ✅ **Single-snapshot batch move**: validate the full batch up front (one `sources(root)` read and one `claims()` lookup across all moving quests and descendants), rewrite all links in one pass against the original-to-final map, apply the `git mv` operations and edited files, run self-holding cleanup and plain-text mention detection once, and validate the resulting tree with `quest check` once at the end.

Decided 2026-12-12 (maintainer, `/quest-run`): ✅ `quest mv <src>... <dest-dir>`, matching `git mv` for moving many quests or epics into one existing destination directory; with two arguments, an existing directory as the last one also moves the source into it, and anything else stays a `<from> <to>` rename (rejected: `--stdin` pairs, a new input syntax with escaping rules; both forms, a second input form to document and test).

Implementation guidance:

- **`packages/core/src/core/edit.ts`**:
  - Generalize `move()` to take a batch of `{ from, to }` pairs directly (updating all callers; no single-pair shim) and rewrite every document's root-absolute links in one pass against the original-to-final map, keeping fragments and percent-encoding, keying returned `texts` by each document's final path, and remapping `missed` links to their post-move paths.
- **`packages/cli/src/move.ts`**:
  - Replace single-pair `moveQuest` with batch planning and validation against one `sources(root)` snapshot before any filesystem or git mutation: check `workTree(root)` once, normalize every path with `treePath()`, reject permanent paths (`quest`, milestones), missing sources, non-quest files, invalid destinations, existing destinations, moves into self, duplicate/conflicting/overlapping moves (including a source or destination that is an ancestor/descendant of another entry), and empty directories.
  - Run one `claims(root, "origin", allMovingBranches, deps)` lookup for the union of all moving quest documents and descendants; refuse the whole batch if any is claimed, leaving the working tree and index untouched.
  - Apply `git mv` for each planned move (creating parent directories as needed), write and stage rewritten documents once via `write()`, run self-holding `Required` cleanup (`remove(..., () => false)`) once over the post-move tree without redundant reads, run plain-text `mentions()` in one combined `git grep` pass across the moved source paths, and run `findings(root)` (`quest check`) once at the end.
- **`packages/cli/src/main.ts` and `README.md`**:
  - Update `mv` argument parsing, `--help`, and `README.md` examples to match the settled CLI shape: with 3+ arguments the last must be an existing directory; with 2, an existing directory destination receives the source, and any other destination is a rename as today.
- **Tests and measurement (`test/move.test.ts`)**:
  - Cover cross-linked batches (quests linking each other, epic moves, fragment links), self-holding `Required` cleanup, single-call claim lookup verification, and atomicity on a bad final entry (missing source, existing destination, overlapping move, or claimed descendant) leaving every file and the git index unchanged.
  - Measure before and after on a large synthetic batch (e.g., ~850-quest tree moving ~80 quests) and record the numbers in PR `## Validation`.

## Closes

- [#1842](https://github.com/kixel-ai/quest/issues/1842)
