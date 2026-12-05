# [M] Slim quest context, clarify subagent scope rule, and trim skill stub descriptions

## Goal

Update `assets/CONTEXT.md` so subagents follow explicit repository invariants (such as cross-package parity) instead of deferring them as unasked scope changes, trim low-signal prose from `assets/CONTEXT.md` and `assets/context/*.md` topic packs, and tighten the 11 installed `quest-*` skill stub descriptions without weakening deterministic `PreToolUse` guardrails.

Non-goals: adding new eval harnesses or benchmark loops (retired per `quest/README.md`), decoupling `quest hook` prose injection from `PreToolUse` checks, or consolidating the 11 `/quest-*` slash skills into fewer entrypoints.

## Plan

Decided 2026-12-04 (maintainer, `/quest-import` of [kixel-ai/quest#1390](https://github.com/kixel-ai/quest/issues/1390)):
- ✅ Keep `quest hook` coupled to `Quests: ` and slim `assets/CONTEXT.md` and `assets/context/*.md` in place so every adopting repository gets lower context overhead with zero new config or hook modes (rejected: decoupling `PreToolUse` guardrails from `CONTEXT.md` prose via a repo opt-out or hook mode; injecting `CONTEXT.md` only on quest branches or skills).
- ✅ Trim the frontmatter `description` of the 11 installed `quest-*` skills to cut the always-on ~3.4 KB system-prompt catalog while keeping all 11 slash skills and leaving `packages/cli/src/skills.ts`'s `compose()` as-is since it already deduplicates guide sections per call (rejected: leaving skill stubs untouched; consolidating stubs into fewer entrypoints).

This quest is the maintainer authorization `AGENTS.md` requires before editing `assets/CONTEXT.md` and `assets/skills/`.

Implementation notes:
- **Subagent scope-change wording (`assets/CONTEXT.md`):** clarify that following an explicit repository rule or invariant within the assigned change (such as cross-package Rust/JS parity or companion API snapshots) is part of the task, not an unasked scope change to defer back to the parent; choosing a new public contract or taking on unrelated work still goes back to the caller.
- **Trim `assets/CONTEXT.md` and `assets/context/*.md`:** cut generic frontier-model defaults and rules already enforced by `quest hook` or repo CI, keeping high-signal non-obvious project rules (`assets/CONTEXT.md` stays well under Claude Code's 10,000-character hook limit). Remember `hooks.ts` already strips `## Checked` and lazy-loads topic packs once per session.
- **Trim `assets/skills/*.md` descriptions:** shorten each installed skill's `description` frontmatter while preserving clear when-to-use and when-not-to-use routing boundaries (`quest guide prompting`).
- Regenerate `docs/context.md` and the repo's installed `.claude/skills/` and `.agents/skills/` stubs with `quest init`, and report before/after byte counts for `assets/CONTEXT.md`, each topic pack, and the combined skill stub catalog in PR `## Validation`.
- Coordinate with [implementer cutover](/quest/m0/telemetry/implementer-cutover.md) if [kixel-ai/quest#1320](https://github.com/kixel-ai/quest/pull/1320) is still open, since it also edits `assets/context/pr.md` and `assets/skills/{iterate,run}.md`.
- Note: [Audit agent instructions](/quest/m1/audit-instructions.md) remains the broader milestone audit across `SETUP.md`, reviewer/classifier prompts, and [kixel-ai/quest#1231](https://github.com/kixel-ai/quest/issues/1231).

## Closes

- [#1390](https://github.com/kixel-ai/quest/issues/1390)

## Related

- [Audit agent instructions](/quest/m1/audit-instructions.md) - broader recurring audit across all shipped instructions and prompts
