# [M] Delete shipped quest audit command, headings, and automatic audit stub generation

## Goal

Remove shipped `quest audit`, the `## Audit` and `## Skipped audits` quest headings, `assets/audits/*`, `assets/audit.md`, and automatic audit stub generation/validation (`planAudits` / `auditFindings`) from `quest init` and `quest check`, deleting this repository's generated `quest/m1/audit-*.md` stubs so repositories run ad-hoc or externally scheduled audits when actually needed instead of maintaining recurring milestone audit boilerplate.

Non-goals: keeping backwards-compatibility shims for `## Audit` or `## Skipped audits` (`AGENTS.md` pre-production policy), or deleting ad-hoc one-off audit/readout quests that do not use `## Audit`.

## Plan

Decided 2026-12-10 (maintainer, `/quest-import` of [#1781](https://github.com/kixel-ai/quest/issues/1781), which was closed as superseded):

- ✅ Delete shipped audits entirely (`quest audit`, `## Audit`, `## Skipped audits`, `assets/audits/*`, `planAudits`, and `quest/m1/audit-*.md`) rather than adding per-repository audit-placement configuration (rejected: adding an audit-placement section to `quest/README.md`; inferring placement from sibling stubs; keeping shipped audits as-is).

Implementation design (`packages/core/src/core/`, `packages/cli/src/audits.ts`, `packages/cli/src/setup.ts`, `packages/cli/src/main.ts`, `packages/cli/src/models.ts`, `assets/`, `quest/m1/audit-*.md`, `README.md`, `test/`):

1. **Remove core schema & stub generator:**
   - Remove `AUDITS`, `planAudits`, `auditStub`, `auditFindings`, and `Audit` / `Skipped audits` heading rules from `packages/core/src/core/` (`init.ts`, `rules.ts`, `parse.ts`, `index.ts`).
   - Stop defaulting `## Audit` quests to `advice` role in `packages/cli/src/models.ts` (keeping `## Role` if still used by readout/advice quests).
2. **Remove CLI subcommand & bundled assets:**
   - Delete `packages/cli/src/audits.ts`, `assets/audit.md`, `assets/audits/`, and the `quest audit` subcommand in `packages/cli/src/main.ts`.
   - Remove audit-stub generation from `quest init` (`packages/cli/src/setup.ts`) and audit-stub references from `assets/AGENTS.md`, `assets/skills/`, `README.md`, and `quest/m1/README.md`.
   - Delete the 8 generated `quest/m1/audit-*.md` stubs in the same PR so `quest check` passes cleanly.
3. **Verification:**
   - Update `test/init.test.ts`, `test/rules.test.ts`, `test/tree.test.ts`, `test/skills.test.ts`, and `test/models.test.ts` to drop shipped-audit expectations and verify `quest check` rejects removed `## Audit` / `## Skipped audits` headings cleanly.
