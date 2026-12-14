# [S] Select this repository's checks and tests by tag

## Goal

Replace the task-name regexes in `just check` and `just test` with `quest test --tag` so adding or renaming a test cannot silently drop it from local checks. Keep the existing tiers and the unfiltered `just gate`.

## Plan

The [maintainer chose to ship tag support first](https://github.com/kixel-ai/quest/pull/1832#issuecomment-7632982628) because older merge and land tools reject the new key.

- Give every `[tests.*]` entry in `quest.toml` exactly one of `check` or `test`. Include `tsc-cache` under `check` and `package` under `test`. Leave setup steps untagged.
- Switch `justfile`'s `_test`, `check` and `test` recipes to `--tag check` and `--tag test`. Preserve native Windows selection and the skip for `package` without Nix.
- Have `[tests.quest-check]` fail with the names of tests carrying neither or both tags. Verify both failures and run `just check` and `just test`.

Verified 2026-12-13 (/quest-run) that the installed merge CLI and the running land watcher's package both report [2e5cb29](https://github.com/kixel-ai/quest/commit/2e5cb29fb3355b9e10e3a2cf708aa166d77a97d0), which includes the parser. Both list `--tag` in `quest test --help` and selected the tagged test with `quest test --query --tier gate --all --tag demo`.
