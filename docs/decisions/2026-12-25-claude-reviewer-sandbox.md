# Confine Claude reviewers with the native sandbox

Status: Current

## Record

Amended 2026-12-25 ([kixel-ai/quest#2473](https://github.com/kixel-ai/quest/pull/2473), implementing the maintainer's 2026-12-23 `/quest-plan` pick): ✅ Confine Claude reviewers with Claude Code's native sandbox instead of `dontAsk` on writers' PRs, and add it under `dontAsk` on contributors' ([contract](../review.md#claude-codes-sandbox)) (rejected: wrapping the whole CLI in `bwrap`/Seatbelt, where the spike's reviewer `Bash` reached the internet over the CLI's own network).
