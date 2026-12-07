# [S] Stop quest's merge driver from aborting git merge on binary files

## Goal

Prevent binary files under `quest/` from aborting `git merge` by scoping `quest init`'s `.gitattributes` rule to `quest/**/*.md merge=quest` and returning Git's normal conflict exit status (`1`, keeping ours untouched) when `quest resolve` / `DRIVER` encounters a binary file in existing repositories that still have `quest/** merge=quest`.

Non-goals: special-casing `.webp` or individual file extensions, or silently choosing one side of a binary conflict.

## Plan

Verified on `main`:

- `packages/core/src/core/init.ts:48` writes `ATTRIBUTES_LINE = "quest/** merge=quest"`, which matches binary assets (such as mockup `.webp` files in `moq-dev/studio#359`) even though `isQuest()` (`packages/core/src/core/doc.ts:139-142`) only handles Markdown files.
- On a both-sides binary edit, `resolveFile()` (`packages/cli/src/resolve.ts:92-101`) throws `cannot merge binary file` -> `quest resolve` exits `2` (`packages/cli/src/main.ts:3058-3066`) -> `DRIVER` (`resolve.ts:36-43`) falls back to `git merge-file`, which refuses binary files and exits `255` -> Git's `ort` strategy treats exit `> 128` as a fatal driver crash and aborts the entire merge with no conflict markers left to resolve.

Implementation notes:

- Change `ATTRIBUTES_LINE` in `packages/core/src/core/init.ts` (and this repository's `.gitattributes`) to `quest/**/*.md merge=quest`, ensuring `quest init` / `quest setup` cleanly upgrades or removes legacy `quest/** merge=quest` lines (check root and nested paths, plus `init.ts:143-145, 359-360` and `packages/cli/src/setup.ts:155`).
- In `packages/cli/src/resolve.ts` (`resolveFile` / `DRIVER`) and `OLD_DRIVERS` (`resolve.ts:49-66` so `heal()` upgrades existing checkouts automatically): when any merge input is binary (contains NUL bytes in the first 8,000 bytes), leave `%A` untouched and exit `1` so Git records a standard binary conflict with both stages preserved instead of falling through to `git merge-file` exit `255`. Preserve exit `2` -> `git merge-file` fallback for non-UTF-8 text files and keep real driver/IO failures distinguishable from conflicts.
- Add an integration test in `test/resolve.test.ts` running a real `git merge` with the installed `DRIVER` on both (a) a binary file under `quest/` modified on both sides (confirming exit 1 conflict with unmerged stages, not an aborted `ort` merge) and (b) a Markdown quest file control.
- Update `README.md` and `quest resolve --help` descriptions so they match the Markdown-only `.gitattributes` scope (`quest/**/*.md merge=quest`) and binary conflict exit `1` behavior instead of claiming `quest/**` or `git merge-file` fallback for binaries.

## Closes

- [#1531](https://github.com/kixel-ai/quest/issues/1531)
