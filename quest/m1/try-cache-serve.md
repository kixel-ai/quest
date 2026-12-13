# [XS] Try and promote shared task passes with quest cache serve

## Goal

Verify the [standalone task cache](https://github.com/kixel-ai/quest/pull/1851) on a real repository and share a working example with maintainers who run the same checks across accounts or worktrees.

## Waiting

- Maintainer (action): Try the README's `quest cache serve` example. Run a cacheable test with the write token, confirm a second worktree reports `cached (hit)` with the read token and `--no-local-cache`, and promote the example without sharing tokens.
