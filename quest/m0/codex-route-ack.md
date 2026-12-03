# [XS] A recorded Codex route exits successfully in PowerShell

## Goal

The briefed standalone routing command succeeds in native PowerShell and POSIX shells after the trusted hook stores the calling session’s route.

## Plan

The Codex hook in `hooks.ts` calls `saveRouting` before it rewrites the command to POSIX `printf`. The first call in this import exited 1 on Windows. Reading the record for the same Codex thread returned size L, Astra and high effort. [1301](https://github.com/kixel-ai/quest/issues/1301) describes the same failure as [1265](https://github.com/kixel-ai/quest/issues/1265). This run establishes persistence for one session.

Use a fixed acknowledgment that each supported shell can execute. Verify both the exit status and the stored child identity and route through the actual hook. Keep recording in the trusted hook, as agreed in [PR 1128](https://github.com/kixel-ai/quest/pull/1128). A hook that never intercepts the call has its own investigation.

## Hosts

- windows - exercise native PowerShell

## Waiting

- Maintainer: For issue [1265](https://github.com/kixel-ai/quest/issues/1265), should the Windows acknowledgment be fixed in the trusted hook?
  - Plan (Recommended) - A saved route currently looks like a failed dispatch in native PowerShell.
  - Close - Accept a nonzero command after a successful write.
- Maintainer: How should issue [1301](https://github.com/kixel-ai/quest/issues/1301) be tracked alongside [1265](https://github.com/kixel-ai/quest/issues/1265)?
  - Close as duplicate (Recommended) - Both reports reach the same post-write acknowledgment and share one verification.
  - Track both in the quest - Keep two issues open until the same implementation lands.

## Closes

- [#1265](https://github.com/kixel-ai/quest/issues/1265)
