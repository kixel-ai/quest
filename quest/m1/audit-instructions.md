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
  - Five sub-agents re-ran `quest context` after SubagentStart had injected it (`packages/cli/src/hooks.ts`, `claimSessionPacks` in `packages/cli/src/context.ts`). Check whether briefs or `AGENTS.md` files still say "run `quest context` before any work" without the planted line's "unless this session already holds its rules" (the older `assets/CONTEXT.md` phrase was already simplified in `assets/CONTEXT.md:4`).
- After the first run opens its PR, ask the maintainer whether to announce the instructions audit in a post (only if most of the run's edits are kept) or leave it in `README.md`'s audit list (folded 2026-12-10 from deleted `quest/m1/try-instructions-audit.md`).

## Audit

- instructions

## Required

- [m0](/quest/m0/README.md) - the audit runs after it

## Related

- [Clarify read-only follow-up scope and run-loop queued-plan wording](/quest/m1/instructions-followup-rules.md) - extracted concrete fixes (`#1231`, `#1238`) so they do not wait for `m0` to empty
