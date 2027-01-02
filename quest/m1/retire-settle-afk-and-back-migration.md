# [S] Migrate back.md to --settle and retire legacy --settle-afk

## Goal

Complete the contract phase of `#3124`'s unified decision settlement once `quest pr decide --settle <index>:<8-hex>` has rolled out across fleet hosts: migrate `packages/cli/assets/skills/back.md:11` from `--settle-afk` to `--settle`, and delete the legacy `--settle-afk`, `--index`, `Settlement.unsure`, and `rules.ts` `--settle-afk` compatibility surface.

Non-goals: changing `--settle <index>:<8-hex>` semantics or editing `run.md` / `yolo.md` (handled in `/quest/m1/update-coordinator-skills-post-rollout.md`).

## Plan

Decided 2027-01-02 (maintainer, `/quest-plan` PR audit): ✅ track the missing contract-phase deletion of `#3124`'s `--settle-afk` / `--index` compatibility layer so it does not become permanent dead surface (whose unhashed `--index` also skips concurrent-edit hash protection).

- **Migrate `packages/cli/assets/skills/back.md:11`:**
  - Update `/quest-back` to list and settle `AFK (unsure):` entries using `quest pr decide <pr> --settle` / `--settle <index>:<8-hex>` instead of `--settle-afk --index <n>`.
- **Delete legacy `--settle-afk` code paths:**
  - Remove `--settle-afk` and `--index` options from `packages/cli/src/commands/pr/decide.ts:44-48,64-68,94`.
  - Remove `Settlement.unsure` handling from `packages/core/src/pr-body-policy.ts:62,74-90` and the `--settle-afk` branch from `packages/cli/src/quest/rules.ts:708`.
  - Update docs (`docs/pull-requests/`), skill stubs (`bun run --silent quest init`), and tests.
- **Governance & verification:**
  - Editing `packages/cli/assets/skills/back.md`, `pr-body-policy.ts`, and `rules.ts` trips `agent_rules` (audit recent `/quest-back` transcripts and expect a maintainer `--pick`).
  - Run `just gate`.

## Required

- [Update coordinator and review skills for --settle and readOnly --review-hosts](/quest/m1/update-coordinator-skills-post-rollout.md) - lands the `run.md`/`yolo.md`/`review.md` skill update first so both `agent_rules` skill PRs sequence cleanly

## Waiting

- kixel-ai/quest: fleet hosts have rolled onto a release carrying `#3124` (`quest pr decide --settle <index>:<8-hex>`) before retiring `--settle-afk` and `--index` (verify via fleet release version and `quest pr decide --help`)
