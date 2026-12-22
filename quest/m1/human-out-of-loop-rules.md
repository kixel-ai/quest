# [M] Cut coordinator prompts and measure what is left by kind

## Goal

Fewer routine prompts reach the maintainer from `/quest-run`, `/quest-import`, and `/quest-afk`, and the remaining coordinator prompts record what they asked about, so the next class to automate is chosen from data.

Non-goals: changing the auto-merge rules narrowed on 2026-12-18, which already cover settled planning and import PRs, exempt bot PRs, routine `.github/` and instruction edits, and settled `decisions pending`; skipping the planning interview; relaxing `--accept` locks (16.8% escapes against 8.1% otherwise); or folding `/quest-import` into `/quest-run`.

## Plan

Decided 2026-12-22 (maintainer, `/quest-plan` factory audit): ✅ auto-decide internal `/quest-import` issues, narrow `AFK (unsure)`, and split the `scope` decision category, while keeping the interview on `quest-plan/*` work, where about one in five scope answers changes the plan (rejected: planning `XS`–`M` quests without an interview). The interview stays the pick, so a settled plan PR still merges without a second prompt.

Baseline since the 2026-12-18 narrowing (`decisions`, 2026-12-19 to 2026-12-22):
- `scope / coordinating`: 878 prompts, 774 answered, 15.5% not the recommendation. The largest class, and too coarse to say which part is safe to automate.
- `merge-pick`: 124 prompts, 50 of 52 answered coordinator picks agreed.

Re-measure prompts from 2026-12-19 before editing rules; earlier rows include prompts the narrowing already removed. Escapes need 7 days to mature, so that evidence uses 2026-12-08 to 2026-12-22 (`v_merge_outcomes`): 0 escapes in 144 mature `quest-import/*` merges.

Implementation:
- **Import triage** (`assets/skills/import.md`, Settle): decide internal `Fix`, `Plan`, and `Close` unasked and record each in the PR or closing comment. Still ask for external or unconfirmed authors, new product features or architecture, and closing a human-filed issue.
- **`AFK (unsure)`** (`assets/skills/afk.md`): drop the catch-all "anything you aren't sure the user would agree with". Keep the listed classes: irreversible, direction, trust boundary, scope cuts, and quest drops. Record other reversible picks as `AFK:`.
- **Hold reasons**: find why `v_merge_outcomes` still lists `.github/` and agent-rule edits as manual reasons after 2026-12-18, and fix the classifier or the rule that disagrees.
- **Categories** (`category()` in `packages/cli/src/decisions.ts`, `packages/core/`): split `scope` by what coordinators ask, such as quest `## Waiting` choices, takeovers of stale claims, untracked-PR triage, and quest deletions. Split `plan` into import and plan by skill, since both skills already return `plan` and never reach `scope`. Derive the split from sampled transcripts, not from this list alone.

## Related

- [Add deterministic quest next --json coordinator planner and slim skill prose](/quest/m1/quest-next-planner.md) - encodes the resulting gates
