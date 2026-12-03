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

## Audit

- instructions

## Waiting

- Maintainer: When should the shared context direct an agent to file follow-ups found while reading code? [Issue 1231](https://github.com/kixel-ai/quest/issues/1231)
  - File during PR or planning work and report during read-only work (Recommended) - honors inspect-only requests and keeps actionable discoveries attached to changes.
  - File for every task - maximizes tracking but depends on each harness to confirm remote writes.
  - Only report - preserves read-only behavior everywhere but makes change authors file every issue manually.
  - Close with current wording - avoids another shared rule change but leaves read-only requests ambiguous.
- Maintainer: How should the retrospective issue be disposed of once its plan amendments and external handoff have owners? [Issue 1238](https://github.com/kixel-ai/quest/issues/1238)
  - Fold the live findings into their owning plans and close the omnibus after those amendments land (Recommended) - the report asks for plan corrections and several findings already have implementations or owners.
  - Keep the omnibus open through all implementations - adds a central checklist but duplicates ownership across releases.
  - Close the entire report as stale - saves planning effort but leaves verified gaps uncovered.
- Maintainer: Should the run skill wait for an already-queued planning PR that adds the next eligible quest? [Issue 1238](https://github.com/kixel-ai/quest/issues/1238)
  - Include queued plans that add work eligible for the active run (Recommended) - lets the coordinator start what was just planned without waiting on unrelated plans.
  - Keep the current unblock-only wording - exits sooner but can strand newly planned work until the next run.

## Required

- [m0](/quest/m0/README.md) - the audit runs after it

## Closes

- [#1231](https://github.com/kixel-ai/quest/issues/1231)
