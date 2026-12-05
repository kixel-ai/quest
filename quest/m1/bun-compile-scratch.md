# [XS] Stage bun build --compile temporary files outside the task-cache input scan

## Goal

`bun run compile` stages Bun's transient `.*.bun-build` temporary files inside ignored `dist/` so parallel `quest test` tasks never fail to hash untracked files and skip recording cache passes.

## Plan

`bun build --compile` writes `.<hash>-00000000.bun-build` in its working directory, which can disappear between `git ls-files --others` and `git hash-object` in `packages/cli/src/task-cache.ts` while `lifecycle-bin` compiles beside `tsc-core`.

- Isolate at the producer without weakening `task-cache.ts`'s untracked-file hashing: run `bun build --compile` from ignored `dist/` with `--config=../bunfig.toml` so `.md` text loaders, `env = false`, and trailing flags (`--target`, `--define` in `release.yml`) keep working identically.
- Open draft PR [kixel-ai/quest#1419](https://github.com/kixel-ai/quest/pull/1419) already implements and validates this fix; rebase it over [kixel-ai/quest#1421](https://github.com/kixel-ai/quest/pull/1421)'s `quest.toml` rename (`[tests.lifecycle-bin]`), delete this quest in that PR, and run a recorded review.

Tests: parallel cold `just gate` records `tsc-core` without missing-file errors, `dist/quest guide` loads bundled Markdown, and `--define` flags still reach `bun build`.

## Closes

- [#1417](https://github.com/kixel-ai/quest/issues/1417)
