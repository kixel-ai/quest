# [XS] Switch run.md unsettled_choices to quest pr decide --settle

## Goal

Update `packages/cli/assets/skills/run.md` so orchestrators clear `unsettled_choices` on `quest-plan/*` and `quest-import/*` PRs with `quest pr decide <pr> --settle <index>:<8-hex> --by orchestrator` once `/quest/m1/slim-quest/unify-pr-decide-settlement.md` has landed and rolled out across fleet hosts and [kixel-ai/quest#3000](https://github.com/kixel-ai/quest/pull/3000) has settled, while keeping composed `run` within `INLINE_LIMIT / 2`.

Non-goals: removing `--settle-afk` or editing `packages/cli/assets/skills/back.md`, adding runtime CLI capability-probing prose to `run.md`, or auto-merging `packages/cli/assets/skills/` edits.

## Plan

Decided 2027-01-01 (orchestrator, `/quest-import` triage of [kixel-ai/quest#3086](https://github.com/kixel-ai/quest/issues/3086)): ✅ update `packages/cli/assets/skills/run.md` in a standalone post-rollout `m1` quest gated on `#3081`, `#3000`, and fleet rollout, keeping `--settle-afk` and `back.md` out of scope (rejected: folding the skill edit into PR `#3000` or `#3081`, which violates `AGENTS.md` expand-contract for fleet-skewed CLI flags in skills; adding runtime CLI capability-probing prose to `run.md`, which spends inline skill budget when the `## Waiting` gate ensures rollout first; and bundling `--settle-afk` / `back.md` retirement into this quest).

Amended 2027-01-01 (maintainer, `/quest-plan` after 2027-01-01 PR audit): ✅ wait for `/quest/m1/slim-quest/unify-pr-decide-settlement.md` so `run.md` targets the unified index-based `quest pr decide <pr> --settle <index>:<8-hex> --by orchestrator` CLI rather than `#3081`'s 32-hex IDs, keeping `back.md` and `--settle-afk` retirement strictly out of scope for a separate follow-up.

- **Skill update (`packages/cli/assets/skills/run.md:16`):**
  - Update the `decide` bullet in `packages/cli/assets/skills/run.md` so `unsettled_choices` directs orchestrators to list entries via `quest pr decide <pr> --settle` and settle each choice with `quest pr decide <pr> --settle <index>:<8-hex> --by orchestrator` (leaving PR waits and `decisions_pending` (`path:line`) on `quest pr decide --by orchestrator`, with `--comment` before `/quest-iterate`).
  - Re-check the surrounding wording after [kixel-ai/quest#3000](https://github.com/kixel-ai/quest/pull/3000) lands, as `#3000` also modifies `packages/cli/assets/skills/run.md`.
  - Keep composed `run` within `INLINE_LIMIT / 2` in `packages/cli/test/skills.test.ts:79-83`.
  - Leave `packages/cli/assets/skills/back.md` and `--settle-afk` untouched in this quest (track switching `back.md` and deleting the `--settle-afk` CLI alias in a separate follow-up once unified `--settle` rolls out).
- **Governance & verification:**
  - Editing `packages/cli/assets/skills/run.md` matches `agent_rules` (`AGENTS.md`), so audit recent cross-host coordinator transcripts before finalizing prose and expect a maintainer `--pick` on the implementing PR.
  - Run `just gate` (confirming `packages/cli/test/skills.test.ts` inline budget and stub sync plus `scripts/docs.test.ts` pass).

## Required

- [Simplify run and yolo skills onto quest next --apply](/quest/m1/cli-redesign/simplify-coordinator-skills.md) - PR #3000 also edits `packages/cli/assets/skills/run.md`
- [Unify quest pr decide settlement onto one index-based relabel flow](/quest/m1/slim-quest/unify-pr-decide-settlement.md) - settle on unified `--settle <index>:<8-hex>` before updating `run.md`

## Waiting

- kixel-ai/quest: release containing unified `quest pr decide --settle <index>:<8-hex>` is rolled out across fleet hosts (verify via fleet release version and `quest pr decide --help`)

## Closes

- [kixel-ai/quest#3086](https://github.com/kixel-ai/quest/issues/3086) - switch `run.md` `unsettled_choices` handling to `quest pr decide --settle` once rolled out
