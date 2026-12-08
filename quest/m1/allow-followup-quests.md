# [S] Allow follow-up quests on quest/* branches in quest check and merge

## Goal

Stop `quest check --base` and `quest merge`'s `landingCheck` from refusing newly added quest files on `quest/*` branches so PRs can land in-repo follow-up quests directly, while keeping the claimed-quest edited-or-deleted check and `closingFindings` intact.

Non-goals: weakening `addsPlans` (`medium` risk floor and standing-pick exclusion in `packages/cli/src/review.ts`, `packages/core/src/core/risk.ts`, `RISK.md`, and `packages/web`), changing `floorPlanned` in `packages/cli/src/review.ts`, re-introducing `packages/core/src/github/duplicates.ts`, or editing shipped rules/skills under `assets/` (handled by [Route in-repo follow-ups to PR quests](/quest/m1/in-pr-followup-quests.md)).

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan`, superseding [kixel-ai/quest#1163](https://github.com/kixel-ai/quest/pull/1163) / [kixel-ai/quest#1174](https://github.com/kixel-ai/quest/pull/1174)'s ban on new quest files in `quest/*` branches):

- ✅ Drop `landed.ts`'s added-quest refusal so all in-repo follow-ups can live in the finding PR by default, keeping separate `quest-plan/<slug>` PRs only when an urgent release blocker would be trapped in a stalled/blocked draft PR (rejected: keeping `#1268`'s mandatory separate PR for every release blocker; dropping the separate-PR escape hatch completely).
- ✅ Keep `addsPlans` (`medium` risk floor + no standing auto-pick) and `floorPlanned` unchanged so PRs adding quests stay reviewed at `medium`+ and surface in normal PR picks without separate per-follow-up keep/drop prompts (rejected: exempting follow-up bug quests from `addsPlans`).

Changes:

- `packages/cli/src/landed.ts`:
  - Remove `added()` and its call in `landed()`, along with `stubs?: boolean` from `landed()`'s options (and the unused `AUDIT`/`AUDITS`/`entries` imports if nothing else in the file uses them).
  - Keep `landed()`'s check that when `branch` starts with `quest/` and its quest exists at `forkPoint`, `commit..head` (or the working tree) deletes or edits that quest.
  - Keep `questAdditions()` (still used by `closingFindings()` to detect renamed/moved quests when checking PR body `Closes #N` keywords) and `closingFindings()` unchanged.
  - Update the file header comment and `landed()` JSDoc.
- `packages/cli/src/main.ts` and `README.md`:
  - Drop `stubs: options.stubs` from the `landed(...)` call in `quest check --base` (keeping `--no-stubs` intact for `check(..., { auditNames })`, `stubFindings()`, and `manifestProblems()`).
  - Update `quest check`'s `--help` text and `README.md`'s `Check a quest's PR` section to remove the added-quest refusal on `quest/*` branches and the `--no-stubs` audit-stub wording tied only to that refusal.
- `test/landed.test.ts`:
  - Replace the refusal assertions for newly added quest files on `quest/*` branches with tests confirming `quest check --base` and `landingCheck` allow newly added quest files (committed, staged, and untracked) on `quest/*` branches while still refusing a `quest/*` branch that neither deletes nor edits its claimed quest, and keeping all `closingFindings` tests passing.

Verification: run `just check` and `just test`.

## Related

- [Route in-repo follow-ups to PR quests](/quest/m1/in-pr-followup-quests.md) - updates shipped rules, skills, audits, and `assets/REVIEW.md` once this lands
