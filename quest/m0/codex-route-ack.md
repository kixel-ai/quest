# [XS] A recorded Codex route exits successfully in PowerShell

## Goal

The briefed standalone routing command succeeds in native PowerShell and POSIX shells after the trusted hook stores the calling session’s route.

## Plan

The Codex hook in `hooks.ts` calls `saveRouting` before rewriting the command to POSIX `printf`. A standalone call on native PowerShell exited 1. The local record for the exact Codex thread contained the requested L, Codex, GPT-6.2 Sol and xhigh. [Issue 1301](https://github.com/kixel-ai/quest/issues/1301) reports the same acknowledgment failure and confirms the hook’s write order.

Use a fixed acknowledgment such as `echo Quest recorded session routing.` and verify the exit status and exact stored child route through the actual hook on PowerShell and POSIX. Keep recording in the trusted hook, as agreed in [PR 1128](https://github.com/kixel-ai/quest/pull/1128).

## Hosts

- windows - exercise native PowerShell

## Waiting

- Maintainer: Plan or close the Codex routing acknowledgment failure on Windows? [Issue 1265](https://github.com/kixel-ai/quest/issues/1265)
  - Plan (Recommended) - A portable acknowledgment fixes the false failure on every native PowerShell dispatch at low cost.
  - Close - The route already persists, so telemetry can still work and the failure is limited to command status.

## Closes

- [#1265](https://github.com/kixel-ai/quest/issues/1265)
