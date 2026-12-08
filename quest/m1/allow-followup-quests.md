# [S] Allow follow-up quests on quest/* branches in quest check and merge

## Goal

Stop `quest check --base` and `quest merge`'s `landingCheck` from refusing newly added quest files on `quest/*` branches so PRs can land in-repo follow-up quests directly, while keeping the claimed-quest edited-or-deleted check and `closingFindings` intact.

Non-goals: weakening `addsPlans` / `addedPlans` (`medium` risk floor and standing-pick exclusion in `packages/core/src/core/risk.ts`, `packages/cli/src/review.ts`, `packages/cli/src/usage.ts`, `RISK.md`, and `packages/web`), changing `floorPlanned` in `packages/cli/src/review.ts`, re-introducing `packages/core/src/github/duplicates.ts`, or editing shipped rules/skills under `assets/` (handled by [Route in-repo follow-ups to PR quests](/quest/m1/in-pr-followup-quests.md)).

## Plan

Decided 2026-12-07 (maintainer, `/quest-plan`, superseding [kixel-ai/quest#1163](https://github.com/kixel-ai/quest/pull/1163) / [kixel-ai/quest#1174](https://github.com/kixel-ai/quest/pull/1174)'s ban on new quest files in `quest/*` branches):

- ✅ Drop `landed.ts`'s added-quest refusal so all in-repo follow-ups can live in the finding PR by default, keeping separate `quest-plan/<slug>` PRs only when an urgent release blocker would be trapped in a stalled/blocked draft PR (rejected: keeping `#1268`'s mandatory separate PR for every release blocker; dropping the separate-PR escape hatch completely).
- ✅ Keep `addsPlans` / `addedPlans` (`medium` risk floor + no standing auto-pick) and `floorPlanned` unchanged so PRs adding quests stay reviewed at `medium`+ and surface in normal PR picks without separate per-follow-up keep/drop prompts (rejected: exempting follow-up bug quests from `addsPlans`). Keeping `floorPlanned` unchanged even for `## Waiting` follow-up stubs accepts the occasional higher review level on small PRs adding a large stub so dual reviewers vet whether the stub clears `assets/REVIEW.md`'s quest-value gate before it enters `quest waiting`, without adding special-case branching to `plannedSize()`.

Changes:

- `packages/cli/src/landed.ts`:
  - Remove `added()` and its call in `landed()`, along with `stubs?: boolean` from `landed()`'s options and its `landingCheck` call site at `packages/cli/src/landed.ts:260` (and drop unused `AUDIT`/`AUDITS`/`entries` imports; keep `treeCheck`'s `auditNames: false` and its comment intact).
  - Keep `landed()`'s check that when `branch` starts with `quest/` and its quest exists at `forkPoint`, `commit..head` (or the working tree) deletes or edits that quest.
  - Keep `questAdditions()` (still used by `closingFindings()` to detect renamed/moved quests when checking PR body `Closes #N` keywords) and `closingFindings()` unchanged; because `closingFindings()` blocks `Closes #N` if a newly added quest in the same PR references `#N`, [Route in-repo follow-ups to PR quests](/quest/m1/in-pr-followup-quests.md) instructs authors to cite the finding/fixing PR rather than a closed issue in separate in-PR follow-ups.
  - Update the file header comment and `landed()` JSDoc.
- `packages/cli/src/main.ts` and `README.md`:
  - Drop `stubs: options.stubs` from the `landed(...)` call in `quest check --base` (keeping `--no-stubs` intact for `check(..., { auditNames })`, `stubFindings()`, and `manifestProblems()`).
  - Update `quest check`'s `--help` text and `README.md`'s `Check a quest's PR` section to remove the added-quest refusal on `quest/*` branches and the `--no-stubs` audit-stub wording tied only to that refusal.
- `test/landed.test.ts`:
  - Replace the refusal assertions for newly added quest files on `quest/*` branches with tests confirming `quest check --base` and `landingCheck` allow newly added quest files (committed, staged, and untracked) on `quest/*` branches while still refusing a `quest/*` branch that neither deletes nor edits its claimed quest, and keeping all `closingFindings` tests passing.

Verification: run `just check` and `just test`.

## Related

- [Route in-repo follow-ups to PR quests](/quest/m1/in-pr-followup-quests.md) - updates shipped rules, skills, audits, and `assets/REVIEW.md` once this lands
