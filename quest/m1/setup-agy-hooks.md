# [M] Install command-guard hooks for Antigravity (agy) in quest setup

## Goal

Extend `quest setup` and `quest hook` to install and enforce Antigravity (`agy`) command-guard hooks with the exact same guard policy used for Claude Code and Codex (failing loud if `agy`'s hook contract cannot block commands in writable mode).

Non-goals: weakening or forking the guard policy for `agy`, or enabling hooks inside read-only `quest advise` / tiebreaker `agy` sandboxes (which intentionally disable customizations).

## Plan

Raised during review of [kixel-ai/quest#1526](https://github.com/kixel-ai/quest/pull/1526): writable `advice`-role quests (`## Audit` stubs, `## Role` naming `advice`, and `quest-import/*` PRs) now route to `agy` (`gemini-4-neon`), while `packages/cli/src/hooks.ts:132-137` only installs hooks for Claude Code (`settings.json`) and Codex (`hooks.json`).

Implementation notes:

- Verify Antigravity's exact user-global hooks config path, `PreToolUse` stdin payload schema (shell/command tool names and argument fields), and block/deny response contract against the installed `agy` binary and `test/live/review-sandbox.test.ts:566-648` (which already exercises `agy` `SessionStart` and `PreToolUse` hooks in `hooks.json`).
- Extend `packages/cli/src/hooks.ts` (`targets()`, hook installer, uninstaller/idempotent merge, and `hook()` evaluator), `packages/cli/src/rules.ts` (`broken()`), and `packages/cli/src/main.ts` (`quest setup` / `quest hook --agy`) so `agy` evaluates the same command guards (force-push, `pkill`/`killall`, CPU-load tools, em-dash/commit checks, etc.) as Claude Code and Codex.
- Fail loud rather than silently succeeding if an `agy` mode or hook format cannot enforce blocks.
- Add tests covering idempotent `quest setup` installation/removal for `agy`, benign command pass-through, and blocked-action reporting with fixture `agy` hook payloads (plus a live `agy` smoke test where installed).

## Closes

- [#1529](https://github.com/kixel-ai/quest/issues/1529)
