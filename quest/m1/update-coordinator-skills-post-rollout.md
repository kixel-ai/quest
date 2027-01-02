# [S] Update coordinator and review skills for --settle and readOnly --review-hosts

## Goal

Update `packages/cli/assets/skills/{run,yolo,review}.md` (and `AGENTS.md` / `finish.md` / `afk.md` wording) in one coordinated post-rollout `agent_rules` PR once fleet hosts carry `#3043` (`--review-hosts` / `readOnly`, already in `v0.39.45`), while structurally freeing headroom under `INLINE_LIMIT / 2`. (`--settle <index>:<8-hex>` ships in the same binary as `quest skill run`, so only `#3043`'s cross-host `readOnly` dispatch contract gates the rollout wait.)

Non-goals: removing `--settle-afk` or editing `packages/cli/assets/skills/back.md`, adding runtime CLI capability-probing prose to skills, or auto-merging `packages/cli/assets/skills/` edits.

## Plan

Decided 2027-01-01 (orchestrator, `/quest-import` `#3086`; amended by maintainer, `/quest-plan` PR audit and backlog audit): ✅ combine `#3086` (`--settle <index>:<8-hex>`), `#3101` (`--exclude` + deferred `quest-plan/*`/`quest-import/*` merges from `#3099`), and `#3072` (`readOnly: true` `--review-hosts` dispatches from `#3043`) into one post-`#3000`, post-rollout `m1` skill update quest so all three fleet-skewed coordinator-skill changes ship together with one transcript audit and one maintainer `--pick` instead of three conflicting `agent_rules` PRs (rejected: landing three separate conflicting PRs against `run.md`/`yolo.md`; folding skill edits ahead of CLI rollout, which violates `AGENTS.md` expand-contract; bundling `--settle-afk` / `back.md` retirement here).

Amended 2027-01-01 (`#3000`): the `--exclude` and planning-merge wording for `#3101` landed in `#3000`, whose skills ship in the same binary as the flag, so it needs no rollout wait. The rest of the combined plan stands.

Amended 2027-01-02 (maintainer, `/quest-plan` PR audit): ✅ keep `#3086` and `#3072` combined in this single `agent_rules` PR, also add `conventional_title` to `run.md:15` and `AGENTS.md:82` (`Merge picks`) + normalize `landing-stopped` → `landing_stopped` in `finish.md`/`afk.md` + verify `import.md:10`'s inline `/quest-merge` handoff without `skills: merge`, and free >1,500 chars under `yolo`'s 15k cap structurally (moving `quest next` action-schema prose into CLI hints/help or trimming rules already enforced by `quest next --apply` / `delegationDenied`) instead of char-golfing around the 134-char margin. Note that `#3086` (`--settle`) ships in the same binary as `quest skill run` (zero cross-host skew), so only `#3072` (`readOnly` cross-host dispatches, shipped in `v0.39.45` via `#3043`) gates the rollout wait.

- **Unified decision settlement (`packages/cli/assets/skills/run.md` — `#3086`):**
  - Update the `decide` bullet in `packages/cli/assets/skills/run.md` so `unsettled_choices` directs orchestrators to list entries via `quest pr decide <pr> --settle` and settle each choice with `quest pr decide <pr> --settle <index>:<8-hex> --by orchestrator` (leaving PR waits and `decisions_pending` (`path:line`) on `quest pr decide --by orchestrator`, with `--comment` before `/quest-iterate`).
  - Add `conventional_title` beside `caused_by` and `landing_stopped` in `run.md:15` and `AGENTS.md:82` (`Merge picks`), matching `packages/cli/src/pr/next/apply.ts:188`; normalize `landing-stopped` → `landing_stopped` in `finish.md:12` and `afk.md:11`; verify `import.md:10` works cleanly without `skills: merge` inlined.
  - Leave `packages/cli/assets/skills/back.md` and `--settle-afk` untouched here (retirement is tracked in `/quest/m1/retire-settle-afk-and-back-migration.md`).
- **Read-only `--review-hosts` dispatches (`packages/cli/assets/skills/{review,yolo}.md` — `#3072`):**
  - Update `yolo.md` to pass `--review-hosts` when the repository's placement rules name review hosts, and update `yolo.md`/`review.md` so a coordinator launches a `readOnly: true` dispatch as `quest --root <clean-base> review <pr-url>` only—with no edits, base merge, build, or check—leaving any findings for the next round's `dispatch_iterate` on `--hosts`.
- **Governance & verification:**
  - Editing `packages/cli/assets/skills/` and `packages/cli/assets/AGENTS.md` matches `agent_rules` (`AGENTS.md`), so audit recent cross-host coordinator transcripts before finalizing prose and expect a maintainer `--pick` on the implementing PR.
  - Structurally free budget headroom (rather than char-golfing around `yolo`'s 134-char margin) by moving `quest next` action-schema prose into CLI hints/help or trimming `## Coordination` rules already enforced mechanically, keeping composed `run`, `yolo`, and `review` comfortably within `INLINE_LIMIT / 2` in `packages/cli/test/skills.test.ts:96-102`, refresh skill stubs (`bun run --silent quest init`), and run `just gate`.

## Waiting

- kixel-ai/quest: fleet hosts have rolled onto a release carrying `#3043` (`--review-hosts` / `readOnly`, already in `v0.39.45`) so cross-host `readOnly` review dispatches are understood everywhere (verify via fleet release version and `quest next --help`)

## Closes

- [kixel-ai/quest#3086](https://github.com/kixel-ai/quest/issues/3086) - switch `run.md` `unsettled_choices` handling to `quest pr decide --settle` once rolled out
- [kixel-ai/quest#3072](https://github.com/kixel-ai/quest/issues/3072) - skills: honor `readOnly` review dispatches from `quest next --review-hosts`

## Related

- [Migrate back.md to --settle and retire legacy --settle-afk](/quest/m1/retire-settle-afk-and-back-migration.md) - follows this quest to finish the `#3124` contract phase
