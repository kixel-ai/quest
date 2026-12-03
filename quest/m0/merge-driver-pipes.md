# [S] The quest merge driver preserves Git’s pipe flags

## Goal

Git can stream a remerge diff to a slow reader across a quest-file conflict, with the driver’s merge result, diagnostics and exit status preserved.

## Plan

The installed driver in `resolve.ts` redirects the capability probe, then runs the Bun resolver with Git’s output descriptors inherited. The issue reports a traced change to the shared descriptor flags and a failed `git log --remerge-diff` with a slow reader.

Isolate both resolver descriptors from Git’s open file descriptions. Keep the merge result in `%A` and relay diagnostics from a separate destination. Exercise the installed driver with a delayed pipe reader, clean and conflicted merges, and the existing fallback. Confirm the stock driver registration updates and custom driver settings survive.

## Waiting

- Maintainer: For issue [1250](https://github.com/kixel-ai/quest/issues/1250), should Quest isolate the resolver’s output descriptors in its installed merge driver?
  - Plan (Recommended) - One fix protects every Git caller and preserves conflict diagnostics.
  - Close - Require each Git consumer to shield its own descriptors.

## Closes

- [#1250](https://github.com/kixel-ai/quest/issues/1250)
