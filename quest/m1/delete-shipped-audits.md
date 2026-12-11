# [M] Delete shipped quest audit command, headings, and automatic audit stub generation

## Goal

Remove shipped `quest audit`, the `## Audit` and `## Skipped audits` quest headings, `assets/audits/*`, `assets/audit.md`, and automatic audit stub generation/validation (`planAudits` / `auditFindings`) from `quest init` and `quest check`, deleting this repository's 8 generated `## Audit` stub files (`audit-brainstorm.md`, `audit-ci.md`, `audit-code.md`, `audit-cost.md`, `audit-deps.md`, `audit-docs.md`, `audit-instructions.md`, `audit-invariants.md`) and letting `quest init` / `quest check --fix` clean up obsolete stubs in downstream repositories automatically.

Non-goals: keeping backwards-compatibility shims for `## Audit` or `## Skipped audits` (`AGENTS.md` pre-production policy), or deleting ad-hoc one-off audit/readout quests that do not use `## Audit` (specifically keeping [audit-role-advice.md](/quest/m1/audit-role-advice.md), which tracks `#1528`, and [mistake-audit.md](/quest/m1/mistake-audit.md)).

## Plan

Decided 2026-12-10 (maintainer, `/quest-import` of [#1781](https://github.com/kixel-ai/quest/issues/1781), which was closed as superseded):

- ✅ Delete shipped audits entirely (`quest audit`, `## Audit`, `## Skipped audits`, `assets/audits/*`, `planAudits`, and generated `## Audit` stubs) rather than adding per-repository audit-placement configuration (rejected: adding an audit-placement section to `quest/README.md`; inferring placement from sibling stubs; keeping shipped audits as-is).

Implementation design (`packages/core/src/core/`, `packages/cli/src/audits.ts`, `packages/cli/src/setup.ts`, `packages/cli/src/move.ts`, `packages/cli/src/main.ts`, `packages/cli/src/models.ts`, `assets/`, `README.md`, `test/`):

1. **Remove core schema & stub generator:**
   - Remove `AUDITS`, `planAudits`, `auditStub`, `auditFindings`, and `Audit` / `Skipped audits` heading rules from `packages/core/src/core/` (`init.ts`, `rules.ts`, `parse.ts`, `index.ts`).
   - Stop defaulting `## Audit` quests to `advice` role in `packages/cli/src/models.ts` (keeping `## Role` for readout/advice quests).
2. **Remove CLI subcommand, bundled assets, and this repo's 8 stubs:**
   - Delete `packages/cli/src/audits.ts`, `assets/audit.md`, `assets/audits/`, and the `quest audit` subcommand in `packages/cli/src/main.ts`.
   - Remove audit-stub generation from `quest init` (`packages/cli/src/setup.ts`) and audit-stub references from `assets/AGENTS.md`, `assets/skills/`, `README.md`, and `quest/m1/README.md`.
   - Delete only the 8 generated `## Audit` stub files in this PR (`quest/m1/audit-brainstorm.md`, `quest/m1/audit-ci.md`, `quest/m1/audit-code.md`, `quest/m1/audit-cost.md`, `quest/m1/audit-deps.md`, `quest/m1/audit-docs.md`, `quest/m1/audit-instructions.md`, `quest/m1/audit-invariants.md`); do NOT delete `quest/m1/audit-role-advice.md` (`#1528`).
3. **Downstream stub cleanup on pin bumps:**
   - Have `quest init` (run during downstream pin upgrades) and `quest check --fix` (`packages/cli/src/move.ts`) automatically delete obsolete files carrying a `## Audit` heading, strip `## Skipped audits` sections, and drop dangling links to those removed stubs so downstream repositories bumping `quest` do not fail `quest check` on `unknown ## Audit`.
4. **Verification:**
   - Update `test/init.test.ts`, `test/rules.test.ts`, `test/tree.test.ts`, `test/skills.test.ts`, and `test/models.test.ts` to drop shipped-audit expectations, verify `quest check` rejects `## Audit` / `## Skipped audits`, and verify `quest init` / `quest check --fix` cleanly removes legacy `## Audit` stubs without touching non-audit quests.
