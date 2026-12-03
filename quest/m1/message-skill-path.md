# [XS] Trim local directories from skill names in message exports

## Goal

`quest messages --json` emits the same skill name for a Claude transcript created on Windows or POSIX, regardless of the host reading it.

## Plan

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan the parser fix in m1. Consumers grouping or sharing local exports need a consistent skill name (rejected: Close and normalize in every consumer).

Normalize the skill at `claudeSkill`, before the value reaches exported answers. Exercise both path spellings on the same host, trailing separators, bare names, and empty or root-only paths. Verify a `quest messages --json` answer contains only the skill name. The December 2 mistake audit normalized 66 affected answers locally. Also verify the shared reader reports `quest-run` in transcript skills for a Windows skill directory.

## Closes

- [#1291](https://github.com/kixel-ai/quest/issues/1291)
