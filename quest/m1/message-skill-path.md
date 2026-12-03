# [XS] Trim local directories from skill names in message exports

## Goal

`quest messages --json` emits the same skill name for a Claude transcript created on Windows or POSIX, regardless of the host reading it.

## Plan

Normalize the skill at `claudeSkill`, before the value reaches exported answers. Exercise both path spellings on the same host, trailing separators, bare names, and empty or root-only paths. Verify a `quest messages --json` answer contains only the skill name. The December 2 mistake audit normalized 66 affected answers locally. The command writes to stdout.

## Closes

- [#1291](https://github.com/kixel-ai/quest/issues/1291)
