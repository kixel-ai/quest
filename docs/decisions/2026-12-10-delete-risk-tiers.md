# Delete risk tiers and shipped audits, then the diff-size bump

Status: Current

Supersedes:

- [Ship one fixed model ladder per quest size](2026-11-22-fixed-model-ladder.md)
- [Rank reviewers, writers, and advisors by review level](2026-11-28-review-levels.md)
- [Add code, review, and advice model roles](2026-12-06-model-roles.md)
- [Trial, expand, then remove pre-start advice](2026-12-09-pre-start-advice.md)

## Record

Amended 2026-12-10 (maintainer, `/quest-import` triage): ✅ Delete `RISK.md`, Haiku's `low`/`medium`/`high` risk classification, `--override <tier>`, and risk-tier review-level shifting ([kixel-ai/quest#1823](https://github.com/kixel-ai/quest/pull/1823), superseding `risk-classifier-value-readout.md` and `posted-override.md`), routing review levels directly from PR `Size` + diff-size escalation while keeping hardcoded `.github/workflows/` and `.github/actions/` protected-path landing/carry/fixer guards and external-contributor security passes; and delete shipped `quest audit`, `## Audit`, `## Skipped audits`, `assets/audits/*`, and generated `## Audit` stubs (delete-shipped-audits.md, superseding `#1781` and the 2026-12-09 built-in `## Audit` brainstorm stub), with downstream repositories removing their obsolete `## Audit` quests explicitly via `quest rm` on upgrade.

Amended 2026-12-20 (maintainer, `/quest-plan`): ✅ Delete the `>300`/`>800` changed-line review bump (`oversized.ts`); review levels come from quest/PR `Size` and planned quests only, superseding the 2026-12-10 diff-size escalation.
