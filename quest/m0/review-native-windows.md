# [S] Run quest review on native Windows

## Goal

`quest review` runs on native Windows with its claude and codex seats, so an agent on a Windows host reviews and marks its own PR ready instead of handing the review to a Linux or macOS host.

Non-goals: grok and agy seats on Windows, and WSL.

## Plan

- `review()` refuses outright on win32 (`packages/cli/src/review.ts:3653`, "use WSL") because the reviewer CLIs there are npm `.cmd` shims, and the reviewer spawn (`review.ts:2194`) passes the resolved program straight to `spawn`, which Node refuses for a batch file without a shell.
- `program.ts`'s `programCommand` already runs a batch file through System32's `cmd.exe` with quoted arguments for `quest agent`. Route the reviewer spawn through it, then delete the win32 refusal.
- claude (`review.ts:1187`) and codex (`review.ts:1333`, `1353`) take their prompts on stdin, so their argv holds only flags and fits a batch command line.
- grok and agy pass multi-line prompts as arguments, which `batchArgument` refuses (line breaks and `%`). On Windows, when one of them resolves to a batch file, it reports `ReviewerUnavailableError` `not supported` and passes its seat on, as an `E2BIG` command line does.
- Tests: fake `claude.cmd` and `codex.cmd` reviewers in `test/review-fakes.ts` on Windows. The native Windows suite (`quest.toml`'s nightly `windows` task) runs a review round through them, and a grok/agy batch shim passes its seat on.
- Update `docs/windows.md`, which lists what native Windows supports.

Decided 2026-12-01 (maintainer, `/quest-plan`): ✅ claude and codex seats only (rejected: moving grok/agy prompts to stdin or a file so every seat works, which grows it to M; and installing WSL on Windows hosts). Found when moq-dev/studio's Windows host could not review [moq-dev/studio#293](https://github.com/moq-dev/studio/pull/293).
