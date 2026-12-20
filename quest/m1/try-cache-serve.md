# [XS] Try and promote shared task passes with quest cache serve

## Goal

Verify the [standalone task cache](https://github.com/kixel-ai/quest/pull/1851) on a real repository and share a working example with maintainers who run the same checks across accounts or worktrees.

## Plan

Progress 2026-12-19 (/quest-run): The shared cache trial passed on `127.0.0.1:0` with generated read and write tokens and repository caching enabled. With `QUEST_TASK_CACHE_URL` set in both worktrees, A uploaded a `quest test --only shellcheck` pass using `QUEST_TASK_CACHE_URL_WRITE_TOKEN` and a fresh `XDG_CACHE_HOME`. B used `QUEST_TASK_CACHE_URL_TOKEN` and `--no-local-cache` and reported `cached (hit)`. Rough edges fixed in [this PR](https://github.com/kixel-ai/quest/pull/2272).

## Waiting

- Maintainer (action): Promote the README’s `quest cache serve` example to maintainers without sharing tokens.
