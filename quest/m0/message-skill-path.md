# [XS] Trim local directories from skill names in message exports

## Goal

`quest messages --json` emits the same skill name for a Claude transcript created on Windows or POSIX, regardless of the host reading it.

## Plan

The reader’s slash-only `CLAUDE_SKILL` pattern can emit an entire Windows path. Exercise both host spellings, trailing separators, bare names and empty or root-only paths. Check an exported decision answer for the leaf name and absence of a local directory.

## Waiting

- Maintainer: How should Quest prioritize the confirmed directory disclosure in the exported `skill` field? [Issue 1291](https://github.com/kixel-ai/quest/issues/1291)
  - Import in m0 (Recommended) - the weekly audit observed 66 affected answers and exported data can disclose local directory names.
  - Import in m1 - repairs the reader as ordinary CLI work while allowing another release.
  - Close - avoids a reader change but leaves consumers to sanitize and regroup the data.

## Closes

- [#1291](https://github.com/kixel-ai/quest/issues/1291)
