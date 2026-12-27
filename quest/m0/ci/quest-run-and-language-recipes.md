# [XS] Adopt quest run and language recipes in Quest

## Goal

After a released `quest` binary supporting `[recipes]` and `[tasks.*]` is rolled out across fleet hosts and `quest-land`, switch `kixel-ai/quest` to the built-in task and language-recipe workflow. Adopt `[recipes]` and `[tasks.*]` in `quest.toml`, switch `queue-build.yml`, `AGENTS.md`, and `CONTRIBUTING.md` to the new commands, and delete the transitional `justfile`.

## Waiting

- Maintainer (action): Release and roll out a `quest` binary supporting `[recipes]` and `[tasks.*]` across fleet hosts and `quest-land`, then verify with `quest --version` and `quest test --json` before adopting the new manifest syntax.
