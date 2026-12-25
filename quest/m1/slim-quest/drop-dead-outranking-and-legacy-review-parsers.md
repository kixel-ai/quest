# [XS] Delete implementer.ts once the quest implementer command is gone

## Goal

Delete `packages/cli/src/telemetry/implementer.ts` and the code that exists only for it, once nothing calls it.

Non-goals: retiring the `quest implementer` command here (the required quest does), or retiring `quest writer` / `WRITER_EXPERIMENTS`.

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan` CLI deletion diet): ✅ delete the `implementer.ts` chain. `quest review` no longer reads the writers or its own session, so the `quest implementer` command is the file's only caller.

- Delete `packages/cli/src/telemetry/implementer.ts` and `packages/cli/test/implementer.test.ts`, then any export only they used.
- Drop `implementer` from `sessionCalls` in `packages/cli/src/quest/hooks/claude.ts` if it is still there, so the hook appends `--claude-session` only to `quest records route`, and drop its mention in `docs/agents.md`.

## Required

- [Cut shipped agent prose](/quest/m1/cut-shipped-agent-prose.md) - removes the `quest implementer` command, the file's last caller
