# [XL] Audit agent instructions

## Goal

Run the `instructions` audit: `quest audit instructions` prints what it checks, what each finding becomes, and how to plan its next run.

## Plan

- The instructions under `assets/` reach every repository's agents, about 2k sessions a week, so they matter most here.
- Beyond the files agents load here, the scope includes what this repository ships to others' agents: everything under `assets/`, `SETUP.md`, `docs/context.md`, `packages/cli/src/rules.ts`, and the instructions code plants or injects that `RISK.md`'s bullet on what `quest` plants or injects names, such as hook context, skill stubs, and the reviewer's and classifier's prompts.
- This audit is the ask `AGENTS.md` wants before editing `CONTRIBUTING.md`, `assets/CONTEXT.md`, `assets/AGENTS.md`, or `assets/skills/`.
- `assets/CONTEXT.md` stays within the 10,000 characters Claude Code shows of a hook's context.
- The model tables in `packages/cli/src/models.ts` belong to the [model check](/quest/m1/model-check.md).
- Evidence from a `/quest-run` session on 2026-11-26, for this audit to weigh:
  - The guide's Prompting rule wants a skill's description to open with when it should and should not run. Of the eight installed skills in `assets/skills/` (`grill` is internal), six don't say when to run; only `quest-afk` and `quest-plan` have a "Use when" clause, and none says when not to run. `quest-import`, `quest-start`, and `quest-merge` are the thinnest.
  - Five sub-agents re-ran `quest context` after SubagentStart had injected it (`packages/cli/src/hooks.ts`, `claimSessionPacks` in `packages/cli/src/context.ts`). Likely causes: `assets/CONTEXT.md`'s "run `quest context <pack...>` directly for any pack", and briefs or `AGENTS.md` files saying "run `quest context` before any work" without the planted line's "unless this session already holds its rules". The audit picks the fix.
- Decided 2026-12-03 (maintainer, /quest-run): ✅ Plan the read-only follow-up rule in this audit. Bring the exact wording of the `assets/CONTEXT.md` clauses “add the rest as follow-ups” and “Add each in-repo one as a quest in the PR that finds it” to the maintainer when the audit runs. Verify the agreed wording through `quest context` for both an inspect-only request and PR or planning work, preserving the filing destinations (in-PR quests for in-repo work, GitHub issues for cross-repo work and external reports) and exceptions (rejected: Close and rely on request precedence). [Read-only scope](https://github.com/kixel-ai/quest/issues/1231)
- In the loop guidance in `assets/skills/run.md`, replace “queued PRs that unblock quests” with “queued PRs that unblock quests or add quests eligible for this run”. Verify a queued plan for an eligible quest keeps a run alive and a plan outside its scope does not. [Retrospective](https://github.com/kixel-ai/quest/issues/1238)

## Audit

- instructions

## Required

- [m0](/quest/m0/README.md) - the audit runs after it

## Closes

- [#1231](https://github.com/kixel-ai/quest/issues/1231)
