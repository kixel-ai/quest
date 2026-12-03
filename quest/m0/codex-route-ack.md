# [XS] A recorded Codex route exits successfully in PowerShell

## Goal

The briefed standalone routing command succeeds in native PowerShell and POSIX shells after the trusted hook stores the calling session’s route.

## Plan

Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan [issue 1265](https://github.com/kixel-ai/quest/issues/1265) (rejected: Close). Use a portable acknowledgment so a successful route write also returns success in native PowerShell. [Maintainer decision](https://github.com/kixel-ai/quest/pull/1306#issuecomment-7367211419)

The Codex hook in `hooks.ts` calls `saveRouting` before rewriting the command to POSIX `printf`. A standalone call on native PowerShell exited 1. The local record for the exact Codex thread contained the requested L, Codex, GPT-6.2 Sol and xhigh. [Issue 1301](https://github.com/kixel-ai/quest/issues/1301) reports the same acknowledgment failure and confirms the hook’s write order.

Use a fixed acknowledgment such as `echo 'Quest recorded session routing.'` (quoted, since PowerShell's `echo` prints each unquoted word on its own line) and verify the exit status and exact stored child route through the actual hook on PowerShell and POSIX. Keep recording in the trusted hook, as agreed in [PR 1128](https://github.com/kixel-ai/quest/pull/1128).

## Hosts

- windows - exercise native PowerShell

## Closes

- [#1265](https://github.com/kixel-ai/quest/issues/1265)
