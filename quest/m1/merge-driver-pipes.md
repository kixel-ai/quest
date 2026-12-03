# [S] The quest merge driver preserves Git’s pipe flags

## Goal

Git can stream a remerge diff to a slow reader across a quest-file conflict, with the driver’s merge result, diagnostics and exit status preserved.

## Plan

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan [issue 1250](https://github.com/kixel-ai/quest/issues/1250) (rejected: Close). Isolate the installed resolver’s output descriptors so a remerge cannot change Git’s pipe flags. [Maintainer decision](https://github.com/kixel-ai/quest/pull/1306#issuecomment-7367211419)

The installed driver in `resolve.ts` redirects the capability probe, then runs the Bun resolver with Git’s output descriptors inherited. The issue reports a traced change to the shared descriptor flags and a failed `git log --remerge-diff` with a slow reader.

First reproduce with the current pinned Bun on Linux. Isolate both resolver descriptors from Git’s open file descriptions. Keep the merge result in `%A` and relay diagnostics from an independent destination. Exercise the installed driver with a delayed pipe reader, clean and conflicted merges, and the existing fallback. Apply the same isolation to the driver `quest land` passes to `git merge` in `land.ts`, or record why it cannot share a pipe with a reader. Add the previous stock string to `OLD_DRIVERS` so the registration updates and custom driver settings survive.

## Hosts

- linux - verify the reported inherited pipe flags

## Closes

- [#1250](https://github.com/kixel-ai/quest/issues/1250)
