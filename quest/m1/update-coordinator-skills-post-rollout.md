# [S] Update coordinator and review skills for --settle and readOnly --review-hosts

## Goal

Update `packages/cli/assets/skills/{run,yolo,review}.md` in one coordinated post-rollout `agent_rules` PR once `/quest/m0/unify-pr-decide-settlement.md` and the fleet CLI release carrying `#3043` (`--review-hosts` / `readOnly`) and unified `--settle <index>:<8-hex>` have both rolled out, while keeping composed skills within `INLINE_LIMIT / 2`.

Non-goals: removing `--settle-afk` or editing `packages/cli/assets/skills/back.md`, adding runtime CLI capability-probing prose to skills, or auto-merging `packages/cli/assets/skills/` edits.

## Plan

Decided 2027-01-01 (orchestrator, `/quest-import` `#3086`; amended by maintainer, `/quest-plan` PR audit and backlog audit): ✅ combine `#3086` (`--settle <index>:<8-hex>`), `#3101` (`--exclude` + deferred `quest-plan/*`/`quest-import/*` merges from `#3099`), and `#3072` (`readOnly: true` `--review-hosts` dispatches from `#3043`) into one post-`#3000`, post-rollout `m1` skill update quest so all three fleet-skewed coordinator-skill changes ship together with one transcript audit and one maintainer `--pick` instead of three conflicting `agent_rules` PRs (rejected: landing three separate conflicting PRs against `run.md`/`yolo.md`; folding skill edits ahead of CLI rollout, which violates `AGENTS.md` expand-contract; bundling `--settle-afk` / `back.md` retirement here).

Amended 2027-01-01 (`#3000`): the `--exclude` and planning-merge wording for `#3101` landed in `#3000`, whose skills ship in the same binary as the flag, so it needs no rollout wait. The rest of the combined plan stands.

- **Unified decision settlement (`packages/cli/assets/skills/run.md` — `#3086`):**
  - Update the `decide` bullet in `packages/cli/assets/skills/run.md` so `unsettled_choices` directs orchestrators to list entries via `quest pr decide <pr> --settle` and settle each choice with `quest pr decide <pr> --settle <index>:<8-hex> --by orchestrator` (leaving PR waits and `decisions_pending` (`path:line`) on `quest pr decide --by orchestrator`, with `--comment` before `/quest-iterate`).
  - Leave `packages/cli/assets/skills/back.md` and `--settle-afk` untouched here (track switching `back.md` and retiring `--settle-afk` once unified `--settle` rolls out).
- **Read-only `--review-hosts` dispatches (`packages/cli/assets/skills/{review,yolo}.md` — `#3072`):**
  - Update `yolo.md` to pass `--review-hosts` when the repository's placement rules name review hosts, and update `yolo.md`/`review.md` so a coordinator launches a `readOnly: true` dispatch as `quest --root <clean-base> review <pr-url>` only—with no edits, base merge, build, or check—leaving any findings for the next round's `dispatch_iterate` on `--hosts`.
- **Governance & verification:**
  - Editing `packages/cli/assets/skills/` and `packages/cli/assets/AGENTS.md` matches `agent_rules` (`AGENTS.md`), so audit recent cross-host coordinator transcripts before finalizing prose and expect a maintainer `--pick` on the implementing PR.
  - Keep composed `run`, `yolo`, and `review` within `INLINE_LIMIT / 2` in `packages/cli/test/skills.test.ts:79-83`, refresh skill stubs (`bun run --silent quest init`), and run `just gate`.

## Required

- [Unify quest pr decide settlement onto one index-based relabel flow](/quest/m0/unify-pr-decide-settlement.md) - settles unified `--settle <index>:<8-hex>` before updating `run.md`

## Waiting

- kixel-ai/quest: release containing `#3043` (`--review-hosts` / `readOnly`) and unified `quest pr decide --settle <index>:<8-hex>` is rolled out across fleet hosts (verify via fleet release version and `quest next --help` / `quest pr decide --help`)

## Closes

- [kixel-ai/quest#3086](https://github.com/kixel-ai/quest/issues/3086) - switch `run.md` `unsettled_choices` handling to `quest pr decide --settle` once rolled out
- [kixel-ai/quest#3072](https://github.com/kixel-ai/quest/issues/3072) - skills: honor `readOnly` review dispatches from `quest next --review-hosts`
