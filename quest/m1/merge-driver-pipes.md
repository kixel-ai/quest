# [S] The quest merge driver preserves Git’s pipe flags

## Goal

Git can stream a remerge diff to a slow reader across a quest-file conflict, with the driver’s merge result, diagnostics and exit status preserved.

## Plan

The installed driver in `resolve.ts` redirects the capability probe, then runs the Bun resolver with Git’s output descriptors inherited. The issue reports a traced change to the shared descriptor flags and a failed `git log --remerge-diff` with a slow reader.

First reproduce with the current pinned Bun on Linux. Isolate both resolver descriptors from Git’s open file descriptions. Keep the merge result in `%A` and relay diagnostics from an independent destination. Exercise the installed driver with a delayed pipe reader, clean and conflicted merges, and the existing fallback. Add the previous stock string to `OLD_DRIVERS` so the registration updates and custom driver settings survive.

## Hosts

- linux - verify the reported inherited pipe flags

## Waiting

- Maintainer: Plan or close the inherited Git pipe failure in the merge driver? [Issue 1250](https://github.com/kixel-ai/quest/issues/1250)
  - Plan (Recommended) - The traced side effect escapes Quest into Git, so fixing the installed driver avoids per-consumer workarounds.
  - Close - The known failure needs a conflicting remerge and a slow reader, and the affected scan already redirects driver output.

## Closes

- [#1250](https://github.com/kixel-ai/quest/issues/1250)
