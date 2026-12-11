# [XS] Clarify read-only follow-up scope and run-loop queued-plan wording

## Goal

Land two concrete instruction fixes extracted from the `m0`-blocked `[XL]` [instructions audit](/quest/m1/audit-instructions.md):

1. Clarify `assets/CONTEXT.md` (and regenerated `docs/context.md`) so the follow-up rules (“add the rest as follow-ups” and “Add each in-repo one as a quest in the PR that finds it”) explicitly state what an inspect-only / read-only request does versus PR or planning work, while preserving the filing destinations (in-PR quests for in-repo work, GitHub issues for cross-repo work and external reports) and exceptions ([kixel-ai/quest#1231](https://github.com/kixel-ai/quest/issues/1231)).
2. Update `assets/skills/run.md`'s loop guidance so “queued PRs unblocking quests” covers “queued PRs unblocking quests or adding quests eligible for this run” ([kixel-ai/quest#1238](https://github.com/kixel-ai/quest/issues/1238)).

Non-goals: running the full `[XL]` `instructions` audit across all shipped assets, hooks, and prompts (remains in [audit-instructions.md](/quest/m1/audit-instructions.md)).

## Plan

Split 2026-12-10 (maintainer, `/quest-plan` backlog audit) from [audit-instructions.md](/quest/m1/audit-instructions.md) so these two settled fixes ship promptly without waiting for `m0` to empty (rejected: leaving `#1231` and `#1238` trapped inside the `m0`-blocked `[XL]` audit).

This quest explicitly authorizes the required edits to `assets/CONTEXT.md`, `docs/context.md`, and `assets/skills/run.md` per `AGENTS.md` (present the exact proposed wording in the PR pick prompt per `quest guide` Questions).

- Keep `assets/CONTEXT.md` within Claude Code's 10,000-character hook limit.
- Verify the updated wording through `quest context` for both inspect-only and PR/planning work, and verify `assets/skills/run.md`'s updated loop rule keeps a `/quest-run` alive for a queued plan PR adding an eligible quest while stopping for plans outside scope.

## Closes

- [#1231](https://github.com/kixel-ai/quest/issues/1231)

## Related

- [Audit agent instructions](/quest/m1/audit-instructions.md) - full recurring audit of shipped instructions
- [Separate /quest-import loop](/quest/m1/separate-quest-import-loop.md) - also edits `assets/skills/run.md`
