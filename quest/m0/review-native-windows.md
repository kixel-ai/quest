# [M] Run quest review on native Windows

## Goal

`quest review` and `quest advise` run on native Windows with every reviewer seat, so an agent on a Windows host reviews and marks its own PR ready instead of handing the review to a Linux or macOS host.

Non-goal: WSL.

## Plan

- `review()` and `advise` refuse outright on win32 (`packages/cli/src/review.ts:3653`, `packages/cli/src/advise.ts:334`, "use WSL"). The reviewer CLIs there are often npm `.cmd` shims, and the reviewer spawn (`review.ts:2194`) passes the resolved program straight to `spawn`, which Node refuses for a batch file without a shell.
- Start reviewers without cmd.exe. Where `which` resolves a native `.exe`, start it. Where it resolves an npm `.cmd` shim, read the shim's target script and start it as `node <script>` with the node the shim would use. Refuse with a clear error, naming the shim, for a batch file that isn't an npm shim. Each seat's argv then reaches the program unchanged: claude's multi-line `--append-system-prompt` (`review.ts:1282`), codex's `-c developer_instructions` (`review.ts:1425`), and grok's and agy's prompt arguments all pass, with no `%`, line-break, or 8191-character cmd.exe limit.
- On win32, end a reviewer's process tree on abort and on forwarded signals with `signalProcess`, as `agent.ts:641` does. `child.kill` ends only the top process, so a reviewer's own children would keep its pipes open, and `run()` resolves only on `close` (`review.ts:2231`).
- Delete both win32 refusals and update `docs/windows.md`, which lists what native Windows supports.
- Tests in the native Windows suite (`quest.toml`'s nightly `windows` task): fake reviewers installed both as an `.exe` and as an npm-style `.cmd` shim run a review round against a fixture base whose AGENTS.md is multi-line and contains `%`. An aborted seat leaves no reviewer process behind.

Decided 2026-12-01 (maintainer, `/quest-plan`): ✅ start reviewers directly, a native `.exe` or an npm shim's script under node (rejected: running them through cmd.exe with `program.ts`'s `programCommand`, which the plan's first review showed fails on multi-line or `%` arguments and long lines, orphans the reviewer when killed, and needs a Windows exception for each future argv change; and installing WSL on Windows hosts). Found when moq-dev/studio's Windows host could not review [moq-dev/studio#293](https://github.com/moq-dev/studio/pull/293).
